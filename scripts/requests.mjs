// Lists the feature requests saved through Claude, or marks one as built.
//
//   npm run requests                 the open ones
//   npm run requests -- done <id>    mark one as built
//
// The app key comes from the Mac's Keychain, so it is in no file and is never printed. Put it
// there once (it asks for the key and does not show it):
//   security add-generic-password -a sairam -s sairam-app-key -w
import { execFileSync } from "node:child_process";

const SITE = process.env.SAIRAM_URL ?? "https://sairamapp.netlify.app";

const appKey = () => {
  if (process.env.SAIRAM_APP_KEY) return process.env.SAIRAM_APP_KEY; // for tests
  try {
    return execFileSync("security", ["find-generic-password", "-a", "sairam", "-s", "sairam-app-key", "-w"], { encoding: "utf8", stdio: "pipe" }).trim();
  } catch {
    console.error("The app key is not in the Keychain yet. Run this once, and paste the key when it asks:\n  security add-generic-password -a sairam -s sairam-app-key -w");
    process.exit(1);
  }
};
const key = appKey();

const api = async (query, init = {}) => {
  const res = await fetch(`${SITE}/api/records?${query}`, { ...init, headers: { "x-app-key": key, "Content-Type": "application/json" } });
  if (!res.ok) {
    console.error(res.status === 401 ? "The key in the Keychain is not the app's key." : `The app answered ${res.status}.`);
    process.exit(1);
  }
  return res.json();
};

const open = (await api("types=feature_request")).filter((r) => r.record_type === "feature_request" && !r.received_date);
const [command, id] = process.argv.slice(2);

if (command === "done") {
  const request = open.find((r) => r.id === id);
  if (!request) {
    console.error("There is no open feature request with that id.");
    process.exit(1);
  }
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  await api(`id=${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ received_date: today }) });
  console.log(`Marked as built: ${request.receipt_no}`);
} else if (open.length === 0) {
  console.log("No open feature requests.");
} else {
  for (const r of open.sort((a, b) => a.receipt_date.localeCompare(b.receipt_date))) {
    console.log(`${r.id}  asked on ${r.receipt_date}\n${r.receipt_no}\n`);
  }
}
