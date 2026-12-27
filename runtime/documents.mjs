import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { createHash } from "node:crypto";
import ipaddr from "ipaddr.js";
import sharp from "sharp";

export const MAX_BYTES = 12 * 1024 * 1024;
export const MAX_PAGES = 40;
export const hash = (b) => createHash("sha256").update(b).digest("hex");
export const invalid = (message = "Invalid document packet", status = 422) => {
  throw Object.assign(new Error(message), { status });
};

export async function publicTarget(raw, resolve = lookup) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    invalid();
  }
  if (
    typeof raw !== "string" ||
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port
  )
    invalid();
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await resolve(host, { all: true });
  if (
    !addresses.length ||
    addresses.some((a) => ipaddr.process(a.address).range() !== "unicast")
  )
    invalid("Expected a public file host");
  return {
    url,
    address: addresses.find((a) => a.family === 4) ?? addresses[0],
  };
}

async function download(raw, remaining, signal) {
  const { url, address } = await publicTarget(raw);
  // Connect only to the checked IP, preserving the URL hostname for TLS.
  const client = url.protocol === "https:" ? https : http;
  const response = await new Promise((resolve, reject) => {
    client
      .get(
        url,
        {
          agent: false,
          signal,
          family: address.family,
          lookup: (_host, _opts, cb) =>
            cb(null, address.address, address.family),
        },
        resolve,
      )
      .on("error", reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    invalid("Could not download file");
  }
  const chunks = [];
  for await (const chunk of response) {
    remaining -= chunk.length;
    if (remaining < 0) invalid("Packet too large", 413);
    chunks.push(chunk);
  }
  return {
    originalname: url.pathname.split("/").pop() || "scan",
    buffer: Buffer.concat(chunks),
  };
}

export async function downloadAll(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_PAGES)
    invalid();
  const result = [],
    signal = AbortSignal.timeout(60000);
  let remaining = MAX_BYTES;
  try {
    for (const url of files) {
      const file = await download(url, remaining, signal);
      remaining -= file.buffer.length;
      result.push(file);
    }
  } catch (err) {
    if (err.status) throw err;
    invalid("Could not download claim files");
  }
  return result;
}

async function renderPdf(buffer, add, remaining) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const { createCanvas } = await import("@napi-rs/canvas");
  const task = getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    maxImageSize: 16000000,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > remaining) invalid("Too many pages", 413);
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const box = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(2.5, 2000 / Math.max(box.width, box.height)),
      });
      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );
      await page.render({ canvasContext: canvas.getContext("2d"), viewport })
        .promise;
      await add(canvas.toBuffer("image/jpeg", 94), i);
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
}

export async function prepare(files) {
  if (!files.length || files.length > MAX_PAGES) invalid();
  if (files.reduce((n, f) => n + f.buffer.length, 0) > MAX_BYTES)
    invalid("Packet too large", 413);
  const sources = [],
    pageAssets = new Map(),
    seen = new Map();
  let size = 0;
  for (const [index, { buffer, originalname }] of files.entries()) {
    async function add(data, page) {
      const image = sharp(data, { limitInputPixels: 20000000 });
      if (!["jpeg", "png"].includes((await image.metadata()).format)) invalid();
      const compressed = await image
        .rotate()
        .resize({
          width: 2000,
          height: 2000,
          fit: "inside",
          withoutEnlargement: true,
        })
        .jpeg({ quality: 90 })
        .toBuffer();
      size += compressed.length;
      if (size > MAX_BYTES || sources.length >= MAX_PAGES)
        invalid("Rendered packet too large", 413);
      const digest = hash(compressed);
      sources.push({ file: originalname, page, file_index: index + 1 });
      pageAssets.set(sources.length, {
        mime: "image/jpeg",
        buffer: compressed,
        words: [],
        digest,
        duplicate_of: seen.get(digest) ?? null,
      });
      if (!seen.has(digest)) seen.set(digest, sources.length);
    }
    try {
      if (buffer.subarray(0, 5).toString() === "%PDF-")
        await renderPdf(buffer, add, MAX_PAGES - sources.length);
      else if (
        (buffer[0] === 255 && buffer[1] === 216) ||
        buffer.subarray(0, 4).toString("hex") === "89504e47"
      )
        await add(buffer, 1);
      else invalid();
    } catch (err) {
      if (err.status) throw err;
      invalid("Expected readable PDF, PNG or JPEG");
    }
  }
  return { sources, pageAssets };
}
