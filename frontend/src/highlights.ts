export type Target = {
  field: string;
  value: string | number | null;
  description?: string;
};
export type Select = (page: number, target?: Target) => void;
export type Word = {
  text: string;
  confidence: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
};

const minimumConfidence = 70;
const anchors: Record<string, RegExp> = {
  admission_date: /\b(admission|admitted)\b/,
  discharge_date: /\b(discharge|discharged)\b/,
  diagnosis: /\bdiagnosis\b/,
  procedure: /\bprocedure\b/,
  patient_name: /\b(patient|name)\b/,
  age: /\bage\b/,
  total_billed: /^(grand )?total( amount)?$/,
};
const clean = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

function sameAmount(word: string, value: string) {
  const number = word.replace(/^(₹|rs\.?)\s*/i, "");
  return (
    /^(?:\d+|\d{1,3}(?:,\d{2})*,\d{3}|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(
      number,
    ) && Number(number.replaceAll(",", "")) === Number(value)
  );
}

// Keep the word order and line boundary. A repeated value needs a unique label.
export function locate(lines: Word[][], target: Target) {
  if (target.value == null) return;
  const amount = ["total_billed", "daily_room_rent", "charge"].includes(
    target.field,
  );
  const value = String(target.value).trim();
  const tokens = amount
    ? [value]
    : value.split(/\s+/).map(clean).filter(Boolean);
  if (!tokens.length || !value) return;
  const candidates: { words: Word[]; anchored: boolean }[] = [];
  for (const line of lines) {
    const normalized = line.map((word) => clean(word.text));
    for (let i = 0; i <= line.length - tokens.length; i++) {
      const match = amount
        ? sameAmount(line[i].text, value)
        : tokens.every((token, j) => normalized[i + j] === token);
      if (!match) continue;
      const prefix = normalized.slice(0, i).filter(Boolean).join(" ");
      let words = line.slice(i, i + tokens.length);
      if (target.field === "charge") {
        const description = target.description
          ?.split(/\s+/)
          .map(clean)
          .filter(Boolean)
          .join(" ");
        if (!description || prefix !== description) continue;
        words = line.slice(0, i + 1);
      }
      const anchored = anchors[target.field]?.test(prefix) ?? false;
      if (
        ["age", "total_billed", "admission_date", "discharge_date"].includes(
          target.field,
        ) &&
        !anchored
      )
        continue;
      candidates.push({ words, anchored });
    }
  }
  const labelled = candidates.filter((c) => c.anchored);
  const matches = labelled.length ? labelled : candidates;
  if (matches.length !== 1) return;
  const { words } = matches[0];
  if (words.some((w) => w.confidence < minimumConfidence)) return;
  return {
    left: Math.min(...words.map((w) => w.left)),
    top: Math.min(...words.map((w) => w.top)),
    right: Math.max(...words.map((w) => w.right)),
    bottom: Math.max(...words.map((w) => w.bottom)),
  };
}
