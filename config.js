// config.js: the only file you need to edit
window.APP_CONFIG = {
  names: ["Vincent", "Janice"],
  startDate: "2026-10-16",
  // The day we became official. Monthsaries fall on this day of each month (Jakarta time).
  anniversary: "2026-12-13",
  // Christmas popup text (shown once on 25 Dec). Edit these lines to say it in your own words.
  christmas: {
    Janice: "Merry Christmas, my love. However far apart we are today, you are in my heart. I am so lucky to have you. ❤",
    Vincent: "Merry Christmas! Janice is thinking of you today. ❤"
  },
  birthdays: { Vincent: "02-01", Janice: "03-23" },
  trip: {
    arrive: "2026-12-03T12:25:00+07:00",
    leave: "2026-12-22T14:15:00+07:00"
  },
  timezones: { Vincent: "Asia/Singapore", Janice: "Asia/Jakarta" },

  // Safe to be public. Never put the service_role key here.
  supabaseUrl: "https://fpfeswlsyxqsslqpgbph.supabase.co",
  supabaseAnonKey: "sb_publishable_lNz9pYhL4IFAr7CQfYbhLw_UnZOtxsm",

  // Public key for notifications. The private half lives only in Supabase.
  vapidPublicKey: "BCToFc6E6dzYgXyBesKjqSUndYKYWZzK6OsPNecSD9E0XyP6qMP-q_jZ7oY62eoE96oBbxbP_pWlCe5inzXnU68"
};
