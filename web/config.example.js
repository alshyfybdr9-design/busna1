// Copy this file to web/config.js (git-ignored) and fill in YOUR project's values.
// Only the PUBLIC values go here: the project URL and the anon / publishable key.
// NEVER put the service_role key, a "sb_secret_" key, the Tap secret key or any Vault secret
// in this file or anywhere in web/ — the app refuses to start with a service_role key.
export default {
  SUPABASE_URL: 'https://YOUR-PROJECT-REF.supabase.co',
  SUPABASE_ANON_KEY: 'YOUR-PUBLIC-ANON-OR-PUBLISHABLE-KEY',
  // Web Push: the VAPID PUBLIC key (starts with "B", 87 characters). Its private half is the
  // VAPID_PRIVATE_KEY secret of the push-send edge function, never here. Leave as is to keep push off.
  VAPID_PUBLIC_KEY: 'YOUR-VAPID-PUBLIC-KEY',
  // One app entry: «جامعة» → «طالب / طالبة» opens the SEPARATE university app at this address with
  // ?g=m or ?g=f added. https only. Leave as is (or empty) and the app shows «تطبيق الجامعة يوصل قريب».
  universityUrl: 'YOUR-UNIVERSITY-APP-URL',
};
