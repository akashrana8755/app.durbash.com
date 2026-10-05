// This Action applies only to Durbash's dedicated Cloudflare Access client.
// It does not modify users or any other application's login behavior.
exports.onExecutePostLogin = async (event, api) => {
  if (event.client.client_id !== "Qlu9fHZBIqpWkE165yLsCzTdHoIES9t1") return;

  if (event.user?.email_verified !== true) {
    return api.access.deny("Verify your email before accessing monitoring.");
  }

  api.idToken.setCustomClaim(
    "https://durbash.com/claims/verified_email",
    "verified",
  );
};
