import {
  PAGE_PROMPT,
  PAGE_TEXT_FIELDS,
  CATEGORIES,
  DOCUMENT_TYPES,
} from "./prompt.mjs";
const object = (properties, required = Object.keys(properties)) => ({
  type: "OBJECT",
  properties,
  required,
});
const list = (items) => ({ type: "ARRAY", items });
const string = { type: "STRING" },
  number = { type: "NUMBER" },
  integer = { type: "INTEGER" };
const numeric = ["age", "days", "daily_room_rent", "total_billed"];
const page = object({
  page_number: integer,
  document_type: { ...string, enum: DOCUMENT_TYPES },
  ...Object.fromEntries(
    PAGE_TEXT_FIELDS.map((k) => [k, { ...string, nullable: true }]),
  ),
  ...Object.fromEntries(numeric.map((k) => [k, { ...number, nullable: true }])),
  eligibility: list(object({ field: string, value: string, quote: string })),
  hindi: {
    ...object({
      original: string,
      english: string,
      handwritten: { type: "BOOLEAN" },
      unclear: { type: "BOOLEAN" },
    }),
    nullable: true,
  },
});
const schema = object({
  pages: list(page),
  lines: list(
    object({
      page: integer,
      description: string,
      category: { ...string, enum: CATEGORIES },
      amount: number,
    }),
  ),
});

export function validatePacket(packet, assets) {
  const { pages, lines } = packet;
  const valid =
    Array.isArray(pages) &&
    pages.length === assets.size &&
    pages.every(
      (p, i) =>
        p.page_number === i + 1 &&
        DOCUMENT_TYPES.includes(p.document_type) &&
        numeric.every(
          (k) => p[k] == null || (Number.isFinite(p[k]) && p[k] >= 0),
        ) &&
        PAGE_TEXT_FIELDS.every(
          (k) => p[k] == null || typeof p[k] === "string",
        ) &&
        Array.isArray(p.eligibility) &&
        p.eligibility.every((f) =>
          [f.field, f.value, f.quote].every((v) => typeof v === "string"),
        ),
    ) &&
    Array.isArray(lines) &&
    lines.every(
      (l) =>
        Number.isInteger(l.page) &&
        pages[l.page - 1]?.document_type === "bill" &&
        CATEGORIES.includes(l.category) &&
        typeof l.description === "string" &&
        Number.isFinite(l.amount) &&
        l.amount >= 0,
    );
  if (!valid) throw new Error("INVALID_EXTRACTION");
  for (const p of pages)
    p.duplicate_of = assets.get(p.page_number).duplicate_of;
  return { pages, lines: lines.filter((l) => !pages[l.page - 1].duplicate_of) };
}

export async function extract(assets, env = process.env, transport = fetch) {
  const key = env.GEMINI_KEY || env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_NOT_CONFIGURED");
  const model = env.GEMINI_MODEL || "gemini-3.1-flash-lite";
  if (!/^[a-zA-Z0-9.-]+$/.test(model)) throw new Error("INVALID_MODEL");
  const parts = [
    {
      text:
        PAGE_PROMPT +
        " Return eligibility as an array of explicit facts only, [] if absent. Return every charge on the first copy of a duplicate bill.",
    },
  ];
  for (const { mime, buffer } of assets.values())
    parts.push({
      inlineData: { mimeType: mime, data: buffer.toString("base64") },
    });
  const response = await transport(
    "https://generativelanguage.googleapis.com/v1beta/models/" +
      model +
      ":generateContent",
    {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(
        Number(env.GEMINI_TIMEOUT_SECONDS || 90) * 1000,
      ),
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          responseSchema: schema,
        },
      }),
    },
  );
  if (!response.ok) throw new Error("GEMINI_" + response.status);
  const data = await response.json();
  const text = data.candidates?.[0]?.content?.parts
    ?.filter((p) => !p.thought)
    .map((p) => p.text)
    .join("");
  if (!text) throw new Error("INVALID_EXTRACTION");
  return validatePacket(JSON.parse(text), assets);
}
