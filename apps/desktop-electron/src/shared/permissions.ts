/**
 * TuGPT Desktop — page permission policy (pure logic, unit-tested).
 *
 * Every permission a web page can request is DENIED by default (paul's
 * D1 posture). The single reviewed exception is `notifications`: the
 * standard HTML5 Notification path is how the TuGPT web app surfaces
 * native desktop notifications (D3), notifications carry no sensor,
 * device or data access, and the OS still shows them under the app's
 * own identity where the user can revoke them system-wide.
 *
 * Anything else — media, geolocation, midi, sensors, clipboard, … —
 * stays denied until a feature genuinely needs it and the exception is
 * reviewed and recorded here.
 */
export function isPermissionAllowed(permission: string): boolean {
  return permission === "notifications";
}
