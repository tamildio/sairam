import { createHash, timingSafeEqual } from "node:crypto";

const MIN_KEY_LENGTH = 16;
const sha256 = (value: string) => createHash("sha256").update(value).digest();

// Every request must carry the app key (x-app-key header). Returns the response to send
// back when it doesn't, or null when the request may go ahead. With no key configured the
// API stays closed rather than open.
export const checkAppKey = (headers: Record<string, string | undefined>) => {
  const expected = process.env.APP_KEY ?? "";
  if (expected.length < MIN_KEY_LENGTH) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: `Set APP_KEY (at least ${MIN_KEY_LENGTH} characters) in the Netlify environment variables` }),
    };
  }
  if (!timingSafeEqual(sha256(headers["x-app-key"] ?? ""), sha256(expected))) {
    return { statusCode: 401, body: JSON.stringify({ error: "Wrong or missing app key" }) };
  }
  return null;
};
