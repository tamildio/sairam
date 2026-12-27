// Picks tenants and readings out of one dictated sentence, such as
// "Saranya reading 15,918 and Paati house 7400". Each name is followed by its reading.

// How each tenant may be said or written down by dictation, in English or Tamil letters.
const SPOKEN_NAMES: Record<string, string[]> = {
  "Maadi veedu": ["maadi", "madi", "maddi", "mottai", "terrace", "upstairs", "மாடி", "மொட்டை"],
  Rajalakshmi: ["rajalakshmi", "rajalaxmi", "rajlakshmi", "raji", "lakshmi", "laxmi", "ராஜலட்சுமி", "லட்சுமி"],
  Sudhaagar: ["sudhaagar", "sudhagar", "sudhakar", "sudagar", "sudakar", "sudha", "சுதாகர்"],
  "Mani Saranya house": ["mani", "money", "saranya", "sharanya", "charanya", "மணி", "சரண்யா", "மணிசரண்யா"],
  "Paati first house": ["paati", "pati", "paatti", "patti", "party", "grandma", "பாட்டி"],
};

const tenantFor = (word: string) =>
  // Tamil adds endings to a name (சுதாகருக்கு), so a Tamil name only has to start the word.
  Object.keys(SPOKEN_NAMES).find((tenant) =>
    SPOKEN_NAMES[tenant].some((name) => word === name || (/[\u0B80-\u0BFF]/.test(name) && word.startsWith(name.replace(/்$/, ""))))
  );

// Dictation may split one number: "15 918" or "9 1 5 6". Anything else is two numbers.
const joinNumber = (parts: string[]) => {
  if (parts.length === 1) return parts[0];
  const thousands = parts.length === 2 && parts[0].length <= 3 && parts[1].length === 3;
  const digits = parts.every((p) => p.length === 1);
  return thousands || digits ? parts.join("") : null;
};

export const parseSpokenReadings = (
  text: string
): { ok: true; readings: Record<string, number> } | { ok: false; error: string } => {
  const words = text.toLowerCase().replace(/(\d),(?=\d)/g, "$1").match(/\d+|[\p{L}\p{M}]+/gu) ?? [];
  const heard = new Map<string, string[]>();
  let current: string | undefined;

  for (const word of words) {
    if (/^\d+$/.test(word)) {
      if (!current) return { ok: false, error: `Heard "${text}". Say the name before the reading ${word}.` };
      heard.get(current)!.push(word);
      continue;
    }
    const tenant = tenantFor(word);
    if (!tenant || (tenant === current && heard.get(tenant)!.length === 0)) continue; // "Mani Saranya" is one name
    if (heard.has(tenant)) return { ok: false, error: `Heard "${text}". ${tenant} was named twice.` };
    heard.set(tenant, []);
    current = tenant;
  }

  if (heard.size === 0) return { ok: false, error: `Heard "${text}". No tenant's name was recognised.` };

  const readings: Record<string, number> = {};
  for (const [tenant, parts] of heard) {
    const number = parts.length > 0 ? joinNumber(parts) : null;
    if (number === null) {
      const problem = parts.length > 0 ? `more than one number for ${tenant}` : `no reading for ${tenant}`;
      return { ok: false, error: `Heard "${text}". There is ${problem}.` };
    }
    readings[tenant] = Number(number);
  }
  return { ok: true, readings };
};
