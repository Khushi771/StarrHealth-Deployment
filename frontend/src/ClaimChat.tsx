import { useEffect, useRef, useState } from "react";
import { FileText, Send, Sparkles, Trash2 } from "lucide-react";
import type { Select, Target } from "./highlights";
import "./chat.css";

type Reply = {
  answer: string;
  topics: string[];
  mode: "gemini" | "local" | "rules";
  sources: (Target & { page: number; title: string })[];
  clauses: { title: string; text: string }[];
};
type Turn = { question: string; reply: Reply };
const prompts = [
  "Summarize this claim",
  "Explain the deductions",
  "Which policy clauses apply?",
  "Any fraud alerts?",
  "What if the hospital were non-network?",
];

export function ClaimChat({
  id,
  revision,
  select,
  active,
}: {
  id: string;
  revision: number;
  select: Select;
  active: boolean;
}) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const conversation = useRef<HTMLDivElement>(null);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (active)
      conversation.current?.lastElementChild?.scrollIntoView({
        block: "nearest",
      });
  }, [turns, pending, active]);

  async function ask(value: string) {
    const question = value.trim();
    if (!question || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setText("");
    setPending(question);
    setError("");
    try {
      const response = await fetch(
        "/api/claims/" + encodeURIComponent(id) + "/chat",
        {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            question,
            revision,
            previous_topics: turns.at(-1)?.reply.topics ?? [],
          }),
        },
      );
      if (!response.ok) {
        setError(
          response.status === 409
            ? "This claim has changed. Reload it before asking again."
            : "Could not load an answer. Please try again.",
        );
        setText(question);
        return;
      }
      const reply: Reply = await response.json();
      setTurns((previous) => [...previous, { question, reply }]);
    } catch {
      if (!controller.signal.aborted) {
        setText(question);
        setError("Connection lost. Please try again.");
      }
    } finally {
      request.current = null;
      setPending("");
    }
  }

  return (
    <div className="claimChat" hidden={!active}>
      <div className="chatHeading">
        <Sparkles size={18} />
        <b>Ask about {id}</b>
        {turns.length > 0 && (
          <button
            aria-label="Clear conversation"
            disabled={!!pending}
            onClick={() => {
              setTurns([]);
              setError("");
              setText("");
            }}
          >
            <Trash2 size={15} />
          </button>
        )}
      </div>
      <small>
        Read-only · Gemini may process your question. Use synthetic data only.
      </small>
      <div
        className="conversation"
        ref={conversation}
        role="log"
        aria-label="Claim conversation"
      >
        {turns.map(({ question, reply }, i) => (
          <article key={i}>
            <div className="asked">{question}</div>
            <div className="reply">
              <small>
                {reply.mode === "gemini"
                  ? "Gemini-assisted lookup"
                  : reply.mode === "rules"
                    ? "Rules engine"
                    : "Local lookup"}{" "}
                · Claim evidence
              </small>
              <div>{reply.answer}</div>
              {!!reply.sources.length && (
                <div className="chatLinks">
                  {reply.sources.map(({ page, title, ...target }, j) => (
                    <button
                      className="source"
                      key={j}
                      onClick={() =>
                        select(page, target.value == null ? undefined : target)
                      }
                    >
                      <FileText size={13} />
                      {title} · p. {page}
                    </button>
                  ))}
                </div>
              )}
              {reply.clauses.map(({ title, text }) => (
                <details key={title}>
                  <summary>{title}</summary>
                  {text}
                </details>
              ))}
            </div>
          </article>
        ))}
        {pending && (
          <div>
            <div className="asked">{pending}</div>
            <small>Checking claim evidence…</small>
          </div>
        )}
      </div>
      {!turns.length && !pending && (
        <div className="chatPrompts">
          {prompts.map((q) => (
            <button key={q} onClick={() => ask(q)}>
              {q}
            </button>
          ))}
        </div>
      )}
      {error && <div role="alert">{error}</div>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          ask(text);
        }}
      >
        <input
          aria-label="Ask a question"
          autoComplete="off"
          maxLength={500}
          placeholder="Ask about this claim…"
          disabled={!!pending}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <button
          className="refresh"
          aria-label="Send question"
          disabled={!!pending || !text.trim()}
        >
          <Send size={17} />
        </button>
      </form>
    </div>
  );
}
