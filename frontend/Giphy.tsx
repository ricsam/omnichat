import { useEffect, useRef, useState } from "react";
import { Search } from "lucide-react";
import { api } from "./api";
import { Modal, useMedia } from "./ui";
import "./giphy.css";

interface Gif {
  id: string;
  rating: string;
  title?: string;
  alt_text?: string;
  username?: string;
  user?: { username?: string; display_name?: string };
  source_tld?: string;
  source?: string;
  source_post_url?: string;
  images?: Record<string, { url?: string }>;
}

const validId = (id: unknown) =>
  typeof id === "string" && /^[a-zA-Z0-9]{1,64}$/.test(id);
const text = (...fields: unknown[]) =>
  fields.find((value): value is string => typeof value === "string" && !!value);

// Only the key comes from Omnichat. Never proxy or retain GIPHY responses.
async function requestGiphy(path: string, abort: AbortSignal, query?: string) {
  const signal = AbortSignal.any([abort, AbortSignal.timeout(12_000)]);
  const { apiKey } = await api<{ apiKey: string }>("/giphy/config", { signal });
  if (!apiKey) throw new Error("GIPHY is not configured");
  const params = new URLSearchParams({ api_key: apiKey, rating: "g" });
  if (query !== undefined) params.set("limit", "24");
  if (query) params.set("q", query);
  const response = await fetch(
    `https://api.giphy.com/v1/gifs/${path}?${params}`,
    {
      signal,
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    },
  );
  if (!response.ok) throw new Error("GIPHY unavailable");
  const { data } = await response.json();
  return data as Gif | Gif[];
}

function Attribution() {
  return (
    <img
      className="giphy-mark"
      alt="Powered by GIPHY"
      src="/identity/powered-by-giphy-light.png"
    />
  );
}

function GifContent({
  gif,
  onPick,
}: {
  gif: Gif;
  onPick?: (id: string) => void;
}) {
  const [failed, setFailed] = useState(false);
  const reduceMotion = useMedia("(prefers-reduced-motion: reduce)");
  const images = gif?.images;
  const thumbnail = images?.fixed_height?.url || images?.fixed_width?.url;
  const src =
    (reduceMotion && images?.fixed_height_still?.url) ||
    (onPick && thumbnail) ||
    images?.downsized?.url ||
    images?.original?.url ||
    thumbnail;
  if (
    failed ||
    !validId(gif?.id) ||
    gif.rating !== "g" ||
    typeof src !== "string" ||
    !/^https:\/\/media[0-4]?\.giphy\.com\//.test(src)
  )
    return <span className="muted">GIF unavailable</span>;

  const title = text(gif.title, gif.alt_text) || "GIF";
  const username = text(gif.username, gif.user?.username);
  const credit = username
    ? `@${username}`
    : text(
        gif.user?.display_name,
        gif.source_tld,
        gif.source,
        gif.source_post_url,
      );
  const image = (
    <img
      className="giphy-media"
      alt={text(gif.alt_text) || title}
      loading="lazy"
      decoding="async"
      crossOrigin="anonymous"
      referrerPolicy="no-referrer"
      src={src}
      onError={() => setFailed(true)}
    />
  );
  const by = credit && (
    <span className="giphy-credit" title={credit}>
      {credit}
    </span>
  );
  return onPick ? (
    <button
      type="button"
      aria-label={`Choose ${title}`}
      onClick={() => onPick(gif.id)}
    >
      {image}
      {by}
    </button>
  ) : (
    <>
      {image}
      <figcaption>
        {by}
        <Attribution />
      </figcaption>
    </>
  );
}

export function GiphyPicker({
  onPick,
  onClose,
}: {
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const [results, setResults] = useState<Gif[] | null>();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResults(undefined);
    const timer = setTimeout(
      async () => {
        try {
          const data = await requestGiphy(
            query ? "search" : "trending",
            signal,
            query,
          );
          if (!signal.aborted) setResults(Array.isArray(data) ? data : null);
        } catch {
          if (!signal.aborted) setResults(null);
        }
      },
      query ? 350 : 0,
    );
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, retry]);

  function choose(id: string) {
    onPick(id);
    onClose();
  }
  return (
    <Modal title="Choose a GIF" onClose={onClose}>
      <div className="giphy-search">
        <Search size={18} aria-hidden />
        <input
          type="search"
          ref={search}
          aria-label="Search GIPHY"
          placeholder="Search GIPHY"
          autoComplete="off"
          maxLength={50}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="giphy-heading">
        <h3>{query ? "Results" : "Trending"}</h3>
        <Attribution />
      </div>
      <div className="giphy-results">
        {results === null ? (
          <p role="alert" className="muted">
            Couldn’t load GIFs.{" "}
            <button
              type="button"
              className="text-button"
              onClick={() => setRetry(retry + 1)}
            >
              Try again
            </button>
          </p>
        ) : !results?.length ? (
          <p role="status" className="muted">
            {results ? "No GIFs found." : "Loading GIFs…"}
          </p>
        ) : (
          <div className="giphy-grid">
            {results.map((gif, i) => (
              <GifContent key={i} gif={gif} onPick={choose} />
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function GiphyImage({ id }: { id: string }) {
  const frame = useRef<HTMLElement>(null);
  const [gif, setGif] = useState<Gif | null>();
  useEffect(() => {
    setGif(undefined);
    if (!validId(id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Avoid spending API quota on offscreen history.
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      try {
        const data = await requestGiphy(id, signal);
        if (!signal.aborted)
          setGif(!Array.isArray(data) && data?.id === id ? data : null);
      } catch {
        if (!signal.aborted) setGif(null);
      }
    });
    observer.observe(frame.current!);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [id]);
  return (
    <figure
      className="giphy-image"
      ref={frame}
      aria-busy={gif === undefined && validId(id)}
    >
      {gif?.id === id ? (
        <GifContent key={id} gif={gif} />
      ) : (
        <span className="muted">
          {gif === null || !validId(id) ? "GIF unavailable" : "Loading GIF…"}
        </span>
      )}
    </figure>
  );
}
