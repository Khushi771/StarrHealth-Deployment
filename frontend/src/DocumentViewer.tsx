import { useEffect, useState, useRef } from "react";
import { locate, type Word, type Target } from "./highlights";
import {
  ChevronLeft,
  ChevronRight,
  Minus,
  Plus,
  RotateCw,
  Scan,
} from "lucide-react";
import { label } from "./format";

export type SourcePage = {
  file: string;
  page: number;
  page_number: number;
  url: string;
};
export type Observation = {
  page_number: number;
  document_type: string;
  subtype?: string;
  duplicate_of: number | null;
  hindi?: {
    original: string | null;
    english: string | null;
    handwritten: boolean;
    unclear: boolean;
  } | null;
  eligibility?: { field: string; value: string; quote: string }[];
};

function ScanImage({ page, target }: { page: SourcePage; target?: Target }) {
  const [lines, setLines] = useState<Word[][] | null>();
  const marker = useRef<HTMLDivElement>(null);
  const enabled = !!target;
  const hindi = /[ऀ-ॿ]/.test(
    String(target?.value ?? "") + (target?.description ?? ""),
  );
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setLines(undefined);
    fetch(page.url + "/words" + (hindi ? "?hindi=true" : ""), {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!controller.signal.aborted) setLines(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLines(null);
      });
    return () => controller.abort();
  }, [enabled, page.url, hindi]);
  const box = target && lines ? locate(lines, target) : undefined;

  const [zoom, setZoom] = useState(100);
  const [angle, setAngle] = useState(0);
  const [ratio, setRatio] = useState(0);
  const [attempt, retry] = useState(0);
  const sideways = angle % 180 !== 0;
  useEffect(() => {
    const mark = marker.current;
    const paper = mark?.closest(".paper");
    if (!paper || !mark || ratio <= 0) return;
    const view = paper.getBoundingClientRect(),
      hit = mark.getBoundingClientRect();
    paper.scrollBy(
      hit.left - view.left + (hit.width - view.width) / 2,
      hit.top - view.top + (hit.height - view.height) / 2,
    );
  }, [target, lines, zoom, angle, ratio]);
  return (
    <>
      <div className="controls">
        <span title={page.file}>
          {page.file} · p. {page.page}
        </span>
        <button
          aria-label="Zoom out"
          disabled={zoom <= 50}
          onClick={() => setZoom(zoom - 25)}
        >
          <Minus />
        </button>
        <output>{zoom}%</output>
        <button
          aria-label="Zoom in"
          disabled={zoom >= 300}
          onClick={() => setZoom(zoom + 25)}
        >
          <Plus />
        </button>
        <button
          aria-label="Rotate clockwise"
          onClick={() => setAngle((angle + 90) % 360)}
        >
          <RotateCw />
        </button>
        <button
          aria-label="Reset view"
          onClick={() => {
            setZoom(100);
            setAngle(0);
          }}
        >
          <Scan />
        </button>
      </div>
      {target && ratio > 0 && (
        <div className="sourceHint" role="status" data-found={!!box}>
          {lines === undefined
            ? "Locating source…"
            : box
              ? "Highlighted on page " + page.page_number
              : "Page only · No reliable text match"}
          <strong>{target.description || label(target.field)}</strong>
        </div>
      )}
      <div className="paper" tabIndex={0} aria-label="Document preview">
        {ratio === 0 && (
          <div className="empty" role="status">
            Loading page…
          </div>
        )}
        {ratio < 0 ? (
          <div className="empty" role="alert">
            Page unavailable
            <button
              onClick={() => {
                setRatio(0);
                retry(attempt + 1);
              }}
            >
              Retry page
            </button>
          </div>
        ) : (
          <div
            className="sheet"
            style={{
              width: zoom + "%",
              aspectRatio: String(sideways ? 1 / ratio : ratio),
              visibility: ratio ? "visible" : "hidden",
            }}
          >
            <div
              className="scanLayer"
              style={{
                width: (sideways ? ratio * 100 : 100) + "%",
                transform: "translate(-50%,-50%) rotate(" + angle + "deg)",
              }}
            >
              <img
                key={attempt}
                src={page.url}
                alt={"Claim page " + page.page_number}
                onError={() => setRatio(-1)}
                onLoad={({ currentTarget: i }) =>
                  setRatio(i.naturalWidth / i.naturalHeight)
                }
              />
              {box && (
                <div
                  className="sourceMark"
                  ref={marker}
                  aria-hidden="true"
                  style={{
                    left: box.left * 100 + "%",
                    top: box.top * 100 + "%",
                    width: (box.right - box.left) * 100 + "%",
                    height: (box.bottom - box.top) * 100 + "%",
                  }}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </>
  );
}

export function DocumentViewer({
  pages,
  observations,
  target,
  current,
  select,
}: {
  pages: SourcePage[];
  target?: Target;
  observations: Observation[];
  current: number;
  select: (n: number) => void;
}) {
  const page = pages.find((p) => p.page_number === current);
  return (
    <section className="viewer" aria-label="Documents">
      <div className="controls">
        <button
          aria-label="Previous document page"
          disabled={current <= 1}
          onClick={() => select(current - 1)}
        >
          <ChevronLeft />
        </button>
        <select
          aria-label="Document page"
          value={current}
          onChange={(e) => select(Number(e.target.value))}
        >
          {pages.map((p) => {
            const o = observations.find((x) => x.page_number === p.page_number);
            return (
              <option key={p.page_number} value={p.page_number}>
                {p.page_number} / {pages.length} ·{" "}
                {label(o?.subtype || o?.document_type || p.file)}
                {o?.duplicate_of ? " · Copy of p. " + o.duplicate_of : ""}
              </option>
            );
          })}
        </select>
        <button
          aria-label="Next document page"
          disabled={current >= pages.length}
          onClick={() => select(current + 1)}
        >
          <ChevronRight />
        </button>
      </div>
      {page ? (
        <ScanImage key={current} page={page} target={target} />
      ) : (
        <div className="empty">No page available</div>
      )}
    </section>
  );
}
