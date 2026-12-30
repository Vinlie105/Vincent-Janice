// booth.js: the photobooth.
// Each person takes 4 photos on their own phone (3-2-1 countdown, a pose prompt for each). Nothing leaves the
// phone until that person taps "Send". When both halves are in, the phone joins them into one strip.
// Once one person has sent, both can see a preview of the strip, so the other can match the poses.
// Photos live in the private Supabase bucket `booth`; rows in booth_rounds / booth_shots say what belongs to what.
(function () {
  'use strict';

  var BUCKET = 'booth';
  var SHOTS = 4;
  var POSES = ['Big smile 😊', 'Silly face 🤪', 'Blow a kiss 😘', 'Heart hands 🫶'];
  var PHOTO = { w: 600, h: 800, quality: 0.85 };          // what each phone uploads (3:4 portrait)
  var STRIP = { w: 420, h: 560, pad: 32, gap: 24, foot: 96 }; // how big each photo is on the strip; gap is between rows
  var COUNT_FROM = 3;
  var COUNT_STEP_MS = 900;
  var BETWEEN_SHOTS_MS = 700;
  var AUTO_COMPOSE = 6;        // build this many newest strips on their own; older ones when opened
  var DELETE_ARM_MS = 4000;
  // which photo sits in which slot (row by row, left then right): 0-3 are the first name's, 4-7 the second's
  var DEFAULT_LAYOUT = '04152637';

  function create(ctx) {
    var S = ctx.S;
    var esc = ctx.esc;
    var toast = ctx.toast;
    var B = { rounds: [], shots: [], state: 'idle', urls: {}, blobs: {}, busy: {}, failed: {}, sig: '', rsig: {}, armed: '', gen: 0 };
    var loadSeq = 0;
    var cam = null;

    function client() { return ctx.sb(); }
    function mineLeft() { return S.me === ctx.names[0]; }
    function byId(id) { return B.rounds.filter(function (r) { return r.id === id; })[0]; }
    function rerender() { if (S.tab === 'booth' || S.tab === 'home') ctx.render(); }

    /* ---------- data ---------- */
    function load() {
      var c = client();
      if (!c || !S.sessionOn) return Promise.resolve();
      var my = ++loadSeq;
      function rounds(cols) {
        return Promise.resolve(c.from('booth_rounds').select(cols).is('deleted_at', null)
          .order('created_at', { ascending: false }).limit(40));
      }
      // until the database has the layout column, carry on without "Move photos"
      return rounds('id,created_by,created_at,layout').then(function (r) {
        B.canMove = !r.error;
        return r.error ? rounds('id,created_by,created_at') : r;
      }).then(function (r) {
        if (r.error) throw r.error;
        var rounds = r.data || [];
        if (!rounds.length) return { rounds: rounds, shots: [] };
        return Promise.resolve(c.from('booth_shots').select('round_id,user_id,n,path,created_at')
          .in('round_id', rounds.map(function (x) { return x.id; }))).then(function (s) {
          if (s.error) throw s.error;
          return { rounds: rounds, shots: s.data || [] };
        });
      }).then(function (d) {
        if (my !== loadSeq || !S.sessionOn) return; // an older answer, or logged out meanwhile
        var rsig = {};
        d.shots.forEach(function (x) { rsig[x.round_id] = (rsig[x.round_id] || '') + x.user_id + x.n + x.created_at + ';'; });
        // a retake on the other phone changes a round's photos: forget the strip we built from the old ones
        Object.keys(B.rsig).forEach(function (id) {
          if (B.rsig[id] !== rsig[id]) { dropStrip(id); delete B.failed[id]; }
        });
        // a rearranged strip has to be rebuilt too
        d.rounds.forEach(function (x) { if (x.layout) rsig[x.id] = (rsig[x.id] || '') + x.layout; });
        var sig = JSON.stringify([d.rounds.map(function (x) { return x.id; }), rsig]);
        var first = B.state !== 'ready';
        B.rounds = d.rounds; B.shots = d.shots; B.rsig = rsig; B.state = 'ready';
        if (first || sig !== B.sig) { B.sig = sig; rerender(); }
      }).catch(function () {
        if (my === loadSeq && B.state !== 'ready') { B.state = 'unavailable'; rerender(); }
      });
    }

    function dropStrip(id) {
      if (B.urls[id]) { try { URL.revokeObjectURL(B.urls[id]); } catch (e) { /* ignore */ } }
      delete B.urls[id]; delete B.blobs[id];
    }

    function reset() {
      loadSeq++; B.gen++;
      closeCam();
      closeArrange();
      Object.keys(B.urls).forEach(function (k) { try { URL.revokeObjectURL(B.urls[k]); } catch (e) { /* ignore */ } });
      B.rounds = []; B.shots = []; B.state = 'idle'; B.urls = {}; B.blobs = {}; B.busy = {}; B.failed = {}; B.sig = ''; B.rsig = {}; B.armed = '';
    }

    function summary(r) {
      var mine = 0, theirs = 0;
      B.shots.forEach(function (s) {
        if (s.round_id !== r.id) return;
        if (s.user_id === S.uid) mine++; else theirs++;
      });
      return { mine: mine >= SHOTS, theirs: theirs >= SHOTS };
    }

    function shotsOf(id, isMine) {
      var list = B.shots.filter(function (s) { return s.round_id === id && ((s.user_id === S.uid) === isMine); });
      list.sort(function (a, b) { return a.n - b.n; });
      return list;
    }

    /* ---------- building a strip ---------- */
    function loadImage(blob) {
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(blob), img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('image')); };
        img.src = url;
      });
    }

    function fetchImage(shot) {
      return client().storage.from(BUCKET).download(shot.path).then(function (res) {
        if (res.error || !res.data) throw new Error('download');
        return loadImage(res.data);
      });
    }

    // the half that has not been sent yet: an empty box naming the pose to do
    function drawEmpty(g, x, y, who, pose) {
      g.fillStyle = '#FFF0F6'; g.fillRect(x, y, STRIP.w, STRIP.h);
      g.textAlign = 'center'; g.fillStyle = '#C2185B';
      g.font = '700 36px sans-serif';
      g.fillText(pose, x + STRIP.w / 2, y + STRIP.h / 2);
      g.font = '600 26px sans-serif';
      g.fillText(who + '’s turn', x + STRIP.w / 2, y + STRIP.h / 2 + 46);
    }

    function layoutOf(id) {
      var r = byId(id);
      return ((r && r.layout) || DEFAULT_LAYOUT).split('').map(Number);
    }

    // photos has 8 entries (see DEFAULT_LAYOUT); a person's four are missing while we wait for them
    function drawStrip(id, photos) {
      var r = byId(id);
      var W = STRIP.pad * 2 + STRIP.w * 2;
      var H = STRIP.pad * 2 + STRIP.h * SHOTS + STRIP.gap * (SHOTS - 1) + STRIP.foot;
      var c = document.createElement('canvas');
      c.width = W; c.height = H;
      var g = c.getContext('2d');
      g.fillStyle = '#FFE3EE'; g.fillRect(0, 0, W, H);
      var order = layoutOf(id);
      for (var i = 0; i < SHOTS; i++) {
        var y = STRIP.pad + i * (STRIP.h + STRIP.gap);
        // one white frame around the pair, with no gap between the two photos
        g.fillStyle = '#FFFFFF'; g.fillRect(STRIP.pad - 8, y - 8, STRIP.w * 2 + 16, STRIP.h + 16);
        for (var side = 0; side < 2; side++) {
          var p = order[i * 2 + side], x = STRIP.pad + side * STRIP.w;
          if (photos[p]) g.drawImage(photos[p], x, y, STRIP.w, STRIP.h);
          else drawEmpty(g, x, y, ctx.names[p < SHOTS ? 0 : 1], POSES[p % SHOTS]);
        }
      }
      var date = new Date(r ? r.created_at : Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
      g.textAlign = 'center'; g.fillStyle = '#C2185B';
      g.font = '700 38px Georgia, serif';
      g.fillText(ctx.names[0] + ' & ' + ctx.names[1] + ' ❤', W / 2, H - STRIP.pad - 38);
      g.font = '600 26px sans-serif';
      g.fillText(date, W / 2, H - STRIP.pad - 4);
      return new Promise(function (resolve, reject) {
        c.toBlob(function (b) { if (b) resolve(b); else reject(new Error('blob')); }, 'image/jpeg', 0.9);
      });
    }

    function compose(id) {
      if (B.urls[id] || B.busy[id] || B.failed[id]) return;
      var mine = shotsOf(id, true), theirs = shotsOf(id, false);
      if (mine.length < SHOTS) mine = [];
      if (theirs.length < SHOTS) theirs = [];
      if (!mine.length && !theirs.length) return;
      B.busy[id] = 1;
      var gen = B.gen, sig = B.rsig[id];
      var left = mineLeft() ? mine : theirs, right = mineLeft() ? theirs : mine;
      Promise.all([Promise.all(left.map(fetchImage)), Promise.all(right.map(fetchImage))]).then(function (imgs) {
        var pad = function (list) { return list.length ? list : [null, null, null, null]; };
        return drawStrip(id, pad(imgs[0]).concat(pad(imgs[1])));
      }).then(function (blob) {
        // logged out, deleted, or new photos arrived while building: the next render builds it again
        if (gen !== B.gen || !byId(id) || B.rsig[id] !== sig) return;
        B.blobs[id] = blob; B.urls[id] = URL.createObjectURL(blob);
      }).catch(function () {
        if (gen === B.gen && B.rsig[id] === sig) B.failed[id] = 1;
      }).then(function () { delete B.busy[id]; rerender(); });
    }

    /* ---------- views ---------- */
    function card() {
      var waiting = B.rounds.some(function (r) { var s = summary(r); return s.theirs && !s.mine; });
      return '<div class="card boothcard"><div class="sec-title"><h2>Photobooth 📸</h2>' +
        '<button class="btn small" data-act="tab" data-v="booth">Open</button></div>' +
        '<p class="muted" style="font-weight:700">' +
        (waiting ? esc(ctx.other()) + ' took a strip. Add your photos whenever you like 💗' : 'Take a strip together, even from far away.') + '</p></div>';
    }

    function roundHtml(r, index) {
      var s = summary(r), other = esc(ctx.other());
      var when = new Date(r.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Jakarta' });
      var del = '<button class="btn ghost small" data-act="booth-del" data-id="' + esc(r.id) + '">' + (B.armed === r.id ? 'Tap again to delete' : 'Delete') + '</button>';
      function btn(act, cls, label) { return '<button class="btn ' + cls + 'small" data-act="' + act + '" data-id="' + esc(r.id) + '">' + label + '</button>'; }

      // the picture: the finished strip, or a preview while one person is still to send
      var pic = '';
      if (s.mine || s.theirs) {
        if (B.urls[r.id]) {
          pic = '<img class="bstrip" alt="' + (s.mine && s.theirs ? 'Photo strip' : 'Photo strip preview') + ' of ' + esc(ctx.names[0]) + ' and ' + esc(ctx.names[1]) + ', ' + esc(when) + '" src="' + B.urls[r.id] + '">';
        } else if (B.failed[r.id]) {
          pic = '<p class="muted">Could not build this one. ' + btn('booth-retry', 'ghost ', 'Try again') + '</p>';
        } else if (index < AUTO_COMPOSE || B.busy[r.id]) {
          pic = '<p class="muted bdev">Developing your strip… 📷</p>';
          setTimeout(function () { compose(r.id); }, 0);
        } else {
          pic = '<p class="muted">' + btn('booth-retry', 'ghost ', 'Show this strip') + '</p>';
        }
      }

      var note = '', main = '';
      if (s.mine && s.theirs) {
        if (B.urls[r.id]) main = btn('booth-save', '', 'Save 📥');
        main += btn('booth-edit', 'ghost ', 'Retake mine');
      } else if (s.mine) {
        note = 'Your photos are in 💗 Waiting for ' + other + '’s whenever they’re ready.';
        main = btn('booth-edit', 'ghost ', 'Retake mine');
      } else if (s.theirs) {
        note = other + ' took theirs 📸 Match the poses when you take yours.';
        main = btn('booth-take', '', 'Take mine');
      } else {
        note = 'A new strip. Nobody has taken photos for it yet.';
        main = btn('booth-take', '', 'Take mine');
      }
      var body = (note ? '<p class="muted" style="font-weight:700">' + note + '</p>' : '') + pic +
        '<div class="btns">' + main + (B.canMove && (s.mine || s.theirs) ? btn('booth-move', 'ghost ', 'Move photos') : '') + del + '</div>';
      return '<div class="card bround"><p class="label">' + esc(when) + '</p>' + body + '</div>';
    }

    function view() {
      var h = '<header class="top"><h1>Photobooth <span class="amp">📸</span></h1><div class="top-end"><button class="btn ghost small" data-act="tab" data-v="home">Back</button></div></header>';
      if (B.state === 'unavailable') {
        return h + '<div class="card"><p>The photobooth is not switched on yet. It needs one more setup step on the database side.</p></div>';
      }
      h += '<div class="card"><p class="muted" style="font-weight:700">Four photos each, side by side. Your photos stay on your phone until you tap Send, and you can retake as often as you like.</p>' +
        '<p style="margin-top:12px"><button class="btn" data-act="booth-new">New strip 📸</button></p></div>';
      if (B.state !== 'ready') return h + '<p class="muted" style="text-align:center">Loading…</p>';
      if (!B.rounds.length) return h + '<p class="muted" style="text-align:center">No strips yet. Start the first one 💗</p>';
      return h + '<div class="stack">' + B.rounds.map(roundHtml).join('') + '</div>';
    }

    /* ---------- the camera ---------- */
    function stopStream() {
      if (cam && cam.stream) { cam.stream.getTracks().forEach(function (t) { t.stop(); }); cam.stream = null; }
    }

    function closeCam() {
      if (!cam) return;
      var c = cam;
      c.token++;
      stopStream();
      if (c.el) c.el.remove();
      c.urls.forEach(function (u) { URL.revokeObjectURL(u); });
      document.body.style.overflow = '';
      cam = null;
    }

    var opening = false;
    function getStream() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.reject(new Error('unsupported'));
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    }

    function cameraBlocked() { toast('Camera is blocked. Allow camera access in your phone settings, then try again.'); }

    function newCam(roundId) {
      // changed[i]: photo i is new on this phone and still has to be sent. picked[i]: chosen to be retaken.
      return { stream: null, roundId: roundId || '', shots: [], urls: [], changed: {}, picked: {}, token: 0, phase: 'ready', el: null, sending: false };
    }

    function openCam(roundId) {
      if (cam || opening) return;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        toast('This phone cannot open the camera here.');
        return;
      }
      opening = true;
      getStream().then(function (stream) {
        opening = false;
        if (cam) { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        cam = newCam(roundId);
        cam.stream = stream;
        buildCam();
      }).catch(function () {
        opening = false;
        cameraBlocked();
      });
    }

    // photos already sent: show them, so you can pick which ones to redo (the camera starts only then)
    function openEdit(roundId) {
      if (cam || opening) return;
      var list = shotsOf(roundId, true);
      if (list.length < SHOTS) { openCam(roundId); return; }
      opening = true;
      var gen = B.gen;
      Promise.all(list.map(function (shot) {
        return client().storage.from(BUCKET).download(shot.path).then(function (res) {
          if (res.error || !res.data) throw new Error('download');
          return res.data;
        });
      })).then(function (blobs) {
        opening = false;
        if (cam || gen !== B.gen) return;
        cam = newCam(roundId);
        cam.shots = blobs;
        cam.urls = blobs.map(function (b) { return URL.createObjectURL(b); });
        cam.phase = 'review';
        buildCam();
      }).catch(function () {
        opening = false;
        toast('Could not load your photos. Check your connection and try again.');
      });
    }

    function buildCam() {
      var el = document.createElement('div');
      el.className = 'bcam'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Photobooth camera');
      el.innerHTML = '<div class="bstage"><video class="bvideo" playsinline muted autoplay></video><div class="bflash"></div>' +
        '<div class="bcount" aria-live="assertive"></div></div>' +
        '<div class="bpose" aria-live="polite"></div><div class="bthumbs"></div><div class="bbtns"></div>';
      document.body.appendChild(el);
      document.body.style.overflow = 'hidden';
      cam.el = el;
      var v = el.querySelector('video');
      if (cam.stream) playStream();
      el.addEventListener('click', function (e) {
        var b = e.target.closest('[data-b]');
        if (!b || !cam) return;
        var a = b.dataset.b;
        if (a === 'close') closeCam();
        else if (a === 'stop') stop();
        else if (a === 'start') run([0, 1, 2, 3]);
        else if (a === 'send') send();
        else if (a === 'pick') { var n = Number(b.dataset.i); cam.picked[n] = !cam.picked[n]; paint(); }
        else if (a === 'retake') retake();
      });
      paint();
    }

    function playStream() {
      var v = cam.el.querySelector('video');
      v.srcObject = cam.stream;
      var p = v.play(); if (p && p.catch) p.catch(function () { /* autoplay is allowed for muted video */ });
    }

    function pickedList() { return [0, 1, 2, 3].filter(function (i) { return cam.picked[i]; }); }

    // redo the picked photos, or all four when none is picked
    function retake() {
      if (cam.phase !== 'review' || cam.starting) return;
      var c = cam, list = pickedList();
      if (!list.length) list = [0, 1, 2, 3];
      c.starting = true;
      getStream().then(function (stream) {
        c.starting = false;
        if (cam !== c || c.phase !== 'review') { stream.getTracks().forEach(function (t) { t.stop(); }); return; }
        c.stream = stream;
        playStream();
        run(list);
      }).catch(function () {
        c.starting = false;
        cameraBlocked();
      });
    }

    // stopping part-way keeps the photos you already have; with no full set yet it closes
    function stop() {
      if (cam.shots.filter(Boolean).length < SHOTS) { closeCam(); return; }
      cam.token++;
      stopStream();
      cam.el.querySelector('.bcount').textContent = '';
      cam.phase = 'review'; paint();
    }

    function paint() {
      if (!cam || !cam.el) return;
      var el = cam.el, ph = cam.phase;
      var btns = el.querySelector('.bbtns'), pose = el.querySelector('.bpose'), th = el.querySelector('.bthumbs'), stage = el.querySelector('.bstage');
      stage.hidden = ph === 'review' || ph === 'sending';
      th.innerHTML = cam.urls.map(function (u, i) {
        var img = '<img alt="' + esc(POSES[i]) + '" src="' + u + '">';
        if (ph !== 'review') return img;
        return '<button class="bpick" data-b="pick" data-i="' + i + '" aria-pressed="' + !!cam.picked[i] + '">' + img + '</button>';
      }).join('');
      th.className = 'bthumbs' + (ph === 'review' || ph === 'sending' ? ' big' : '');
      if (ph === 'ready') {
        pose.textContent = 'Four photos. A countdown before each one.';
        btns.innerHTML = '<button class="btn" data-b="start">Start 📸</button><button class="btn ghost" data-b="close">Close</button>';
      } else if (ph === 'shooting') {
        btns.innerHTML = '<button class="btn ghost" data-b="stop">Stop</button>';
      } else if (ph === 'review') {
        var n = pickedList().length, unsent = Object.keys(cam.changed).length > 0;
        pose.textContent = 'Tap any photo you want to redo';
        btns.innerHTML = (unsent ? '<button class="btn" data-b="send">Send 📸</button>' : '') +
          '<button class="btn ghost" data-b="retake">' + (n ? 'Retake ' + n + ' picked' : 'Retake all') + '</button>' +
          '<button class="btn ghost" data-b="close">' + (unsent ? 'Discard' : 'Close') + '</button>';
      } else if (ph === 'sending') {
        pose.textContent = 'Sending…';
        btns.innerHTML = '';
      }
    }

    function snap() {
      var v = cam.el.querySelector('video');
      var vw = v.videoWidth, vh = v.videoHeight;
      var track = cam.stream && cam.stream.getVideoTracks()[0];
      if (!vw || !vh || !track || track.readyState !== 'live' || track.muted) return Promise.reject(new Error('no video'));
      var target = PHOTO.w / PHOTO.h, sw = vw, sh = vh;
      if (vw / vh > target) sw = vh * target; else sh = vw / target;
      var c = document.createElement('canvas');
      c.width = PHOTO.w; c.height = PHOTO.h;
      var g = c.getContext('2d');
      g.translate(PHOTO.w, 0); g.scale(-1, 1); // mirrored, like a selfie
      g.drawImage(v, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, PHOTO.w, PHOTO.h);
      return new Promise(function (resolve, reject) {
        c.toBlob(function (b) { if (b) resolve(b); else reject(new Error('blob')); }, 'image/jpeg', PHOTO.quality);
      });
    }

    function run(list) {
      if (!cam || cam.phase === 'shooting') return;
      var tok = ++cam.token, k = 0;
      cam.picked = {};
      cam.phase = 'shooting'; paint();
      var pose = cam.el.querySelector('.bpose'), count = cam.el.querySelector('.bcount'), flash = cam.el.querySelector('.bflash');
      function alive() { return cam && cam.token === tok; }
      function countdown(n, done) {
        if (!alive()) return;
        if (n === 0) { count.textContent = ''; done(); return; }
        count.textContent = String(n);
        setTimeout(function () { countdown(n - 1, done); }, COUNT_STEP_MS);
      }
      function next() {
        if (!alive()) return;
        if (k >= list.length) { stopStream(); cam.phase = 'review'; paint(); return; }
        var i = list[k];
        pose.textContent = (i + 1) + ' / ' + SHOTS + '  ·  ' + POSES[i];
        countdown(COUNT_FROM, function () {
          snap().then(function (blob) {
            if (!alive()) return;
            if (cam.urls[i]) URL.revokeObjectURL(cam.urls[i]);
            cam.shots[i] = blob; cam.urls[i] = URL.createObjectURL(blob); cam.changed[i] = true;
            flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
            paint(); k++;
            setTimeout(next, BETWEEN_SHOTS_MS);
          }).catch(function () {
            if (!alive()) return;
            toast('Could not take that one. Try again.');
            if (cam.shots.filter(Boolean).length < SHOTS) { cam.phase = 'ready'; paint(); }
            else stop();
          });
        });
      }
      next();
    }

    function send() {
      if (!cam || cam.sending || cam.shots.filter(Boolean).length < SHOTS) return;
      var which = Object.keys(cam.changed).map(Number);
      if (!which.length) return;
      var c = cam, db = client();
      c.sending = true; c.phase = 'sending'; paint();
      var ensureRound = c.roundId ? Promise.resolve(c.roundId)
        : Promise.resolve(db.from('booth_rounds').insert({}).select('id').single()).then(function (r) {
          if (r.error || !r.data) throw new Error('create');
          c.roundId = r.data.id;
          return c.roundId;
        });
      ensureRound.then(function (rid) {
        var me = S.uid;
        var up = which.map(function (i) {
          return db.storage.from(BUCKET).upload(rid + '/' + me + '-' + (i + 1) + '.jpg', c.shots[i], { contentType: 'image/jpeg', upsert: true, cacheControl: '0' })
            .then(function (r) { if (r.error) throw r.error; });
        });
        return Promise.all(up).then(function () {
          var rows = which.map(function (i) { return { round_id: rid, user_id: me, n: i + 1, path: rid + '/' + me + '-' + (i + 1) + '.jpg' }; });
          return db.from('booth_shots').upsert(rows, { onConflict: 'round_id,user_id,n' });
        }).then(function (r) {
          if (r && r.error) throw r.error;
          dropStrip(rid);
          delete B.failed[rid];
        });
      }).then(function () {
        closeCam();
        ctx.burst(['📸', '💗', '✨', '🩷'], 24);
        toast('Sent 📸');
        load();
      }).catch(function () {
        toast('Could not send. Check your connection and try again.');
        if (cam === c) { c.sending = false; c.phase = 'review'; paint(); }
      });
    }

    /* ---------- moving photos around ---------- */
    var arr = null, arrOpening = false;

    function closeArrange() {
      if (!arr) return;
      arr.el.remove();
      arr.urls.forEach(function (u) { if (u) URL.revokeObjectURL(u); });
      document.body.style.overflow = '';
      arr = null;
    }

    function openArrange(id) {
      if (cam || arr || arrOpening) return;
      arrOpening = true;
      var gen = B.gen, mine = shotsOf(id, true), theirs = shotsOf(id, false);
      var sides = mineLeft() ? [mine, theirs] : [theirs, mine];
      var jobs = [0, 1, 2, 3, 4, 5, 6, 7].map(function (p) {
        var list = sides[p < SHOTS ? 0 : 1];
        if (list.length < SHOTS) return Promise.resolve(null);
        return client().storage.from(BUCKET).download(list[p % SHOTS].path).then(function (res) {
          if (res.error || !res.data) throw new Error('download');
          return res.data;
        });
      });
      Promise.all(jobs).then(function (blobs) {
        arrOpening = false;
        if (cam || arr || gen !== B.gen || !byId(id)) return;
        var el = document.createElement('div');
        el.className = 'bcam'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-label', 'Move photos');
        arr = { id: id, el: el, order: layoutOf(id), picked: -1, saving: false,
          urls: blobs.map(function (b) { return b ? URL.createObjectURL(b) : ''; }) };
        el.addEventListener('click', onArrange);
        document.body.appendChild(el);
        document.body.style.overflow = 'hidden';
        paintArrange();
      }).catch(function () {
        arrOpening = false;
        toast('Could not load the photos. Check your connection and try again.');
      });
    }

    function paintArrange() {
      var cells = arr.order.map(function (p, slot) {
        var who = ctx.names[p < SHOTS ? 0 : 1], label = esc(who + ', ' + POSES[p % SHOTS]);
        return '<button class="bslot" data-b="slot" data-i="' + slot + '" aria-pressed="' + (arr.picked === slot) + '" aria-label="' + label + '">' +
          (arr.urls[p] ? '<img alt="" src="' + arr.urls[p] + '">' : '<span>' + label + '</span>') + '</button>';
      }).join('');
      arr.el.innerHTML = '<div class="bpose">Tap two photos to swap them</div><div class="bgrid">' + cells + '</div>' +
        '<div class="bbtns"><button class="btn" data-b="keep">Save layout</button><button class="btn ghost" data-b="reset">Reset</button>' +
        '<button class="btn ghost" data-b="cancel">Cancel</button></div>';
    }

    function onArrange(e) {
      var b = e.target.closest('[data-b]');
      if (!b || !arr || arr.saving) return;
      var a = b.dataset.b;
      if (a === 'cancel') { closeArrange(); return; }
      if (a === 'keep') { saveArrange(); return; }
      if (a === 'reset') { arr.order = DEFAULT_LAYOUT.split('').map(Number); arr.picked = -1; }
      else {
        var n = Number(b.dataset.i);
        if (arr.picked < 0) arr.picked = n;
        else {
          var t = arr.order[n]; arr.order[n] = arr.order[arr.picked]; arr.order[arr.picked] = t;
          arr.picked = -1;
        }
      }
      paintArrange();
    }

    function saveArrange() {
      var c = arr;
      c.saving = true;
      Promise.resolve(client().from('booth_rounds').update({ layout: c.order.join('') }).eq('id', c.id)).then(function (r) {
        if (r.error) throw r.error;
        if (arr === c) closeArrange();
        dropStrip(c.id); delete B.failed[c.id];
        toast('Saved 📸');
        return load();
      }).catch(function () {
        c.saving = false;
        toast('Could not save that. Try again.');
      });
    }

    /* ---------- actions ---------- */
    function newRound() { openCam(''); }

    function save(id) {
      var b = B.blobs[id];
      if (!b) return;
      var name = 'vincent-janice-' + id.slice(0, 8) + '.jpg';
      var f = null;
      try { f = new File([b], name, { type: 'image/jpeg' }); } catch (e) { f = null; }
      if (f && navigator.canShare && navigator.canShare({ files: [f] })) {
        navigator.share({ files: [f] }).catch(function () { /* cancelled */ });
        return;
      }
      var a = document.createElement('a');
      a.href = B.urls[id]; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
    }

    function remove(id) {
      if (B.armed !== id) {
        B.armed = id; rerender();
        setTimeout(function () { if (B.armed === id) { B.armed = ''; rerender(); } }, DELETE_ARM_MS);
        return;
      }
      B.armed = '';
      Promise.resolve(client().from('booth_rounds').update({ deleted_at: new Date().toISOString() }).eq('id', id)).then(function (r) {
        if (r.error) throw r.error;
        dropStrip(id);
        return load();
      }).catch(function () { toast('Could not delete that. Try again.'); });
    }

    function act(name, el) {
      var id = el && el.dataset ? el.dataset.id : '';
      if (name === 'booth-new') newRound();
      else if (name === 'booth-take') openCam(id);
      else if (name === 'booth-edit') openEdit(id);
      else if (name === 'booth-move') openArrange(id);
      else if (name === 'booth-save') save(id);
      else if (name === 'booth-del') remove(id);
      else if (name === 'booth-retry') { delete B.failed[id]; compose(id); rerender(); }
    }

    document.addEventListener('visibilitychange', function () { if (document.hidden && cam) closeCam(); });

    return { view: view, card: card, load: load, act: act, reset: reset };
  }

  window.VJ_BOOTH = { create: create };
})();
