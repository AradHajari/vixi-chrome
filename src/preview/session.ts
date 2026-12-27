// The live preview of what an agent works in: one card per reply, with its tabs and windows as a stack.
//
// There is one session per MCP connection. It alone decides which card is live, what is in the stack and in which order,
// and whether a picture may be shown. The cards in the chat and the floating window draw what `look` answers and nothing
// else. Every picture comes from the screen as it is, with Vixi's own border, cursor and bar in it.
import { createHash } from "node:crypto";

/** A browser tab or an app's window that Vixi is using for this connection. One it has let go of is not a view. */
export interface View {
  /** Never given to anything else, by this source or another. */
  readonly id: string;
  readonly kind: "tab" | "window";
  readonly title: string;
  /** When a call last used it (Date.now). */
  readonly at: number;
  /** held: the user has it. private: it shows something Vixi may not read. */
  readonly state: "live" | "held" | "private";
}

export interface Picture {
  readonly mime: "image/jpeg" | "image/png";
  readonly data: string;
  /** The radius of the window's corners, as a part of the picture's width. */
  readonly corner?: number;
}

/** Which picture somebody has. `sharp`: the one that follows once nothing moves, with every pixel. */
export interface Seen {
  readonly hash: string;
  readonly sharp: boolean;
}

/**
 * What a view looks like now. Without `picture` it still looks as in `seen`. busy: no telling at the moment. gone: not a
 * view any more.
 */
export type Look =
  | (Seen & { readonly state: "live"; readonly picture?: Picture })
  | { readonly state: "held" | "private" | "gone" | "busy" };

export interface Source {
  /** Fails while it cannot tell: then what it said last stands. */
  views(): Promise<View[]>;
  /** Answers when the view no longer looks like `seen`, at the latest after `ms`. */
  look(id: string, seen: Seen | undefined, ms: number, signal: AbortSignal): Promise<Look>;
  /** Brings the real tab or window to the front. */
  show?(id: string): Promise<void>;
}

export interface Shown {
  readonly id: string;
  readonly kind: View["kind"];
  readonly title: string;
  /** No picture of it may be on any screen now. */
  readonly hidden?: true;
}

export interface Ask {
  /** Who asks: a new question ends the one before. */
  readonly viewer: string;
  /** The number of the card it is about. The floating window has none. */
  readonly card?: number | undefined;
  /** The view to show, if not the one the agent is in. */
  readonly view?: string | undefined;
  /** What the last answer said, and its picture: the next answer waits for something new. */
  readonly version?: string | undefined;
  readonly seen?: string | undefined;
  /** One picture now and then, for a small one among others. */
  readonly small?: boolean;
  /** The card has gone out of sight: with its whole chat, or because the user has scrolled on. */
  readonly left?: "hidden" | "scrolled" | undefined;
}

export interface Answer {
  /** idle: the last picture of what was closed. lost: no picture for a while. done: the work is over. */
  readonly state: "live" | "held" | "private" | "idle" | "lost" | "done";
  readonly views: readonly Shown[];
  /** The view shown, and the one the agent is in. */
  readonly view?: string | undefined;
  readonly current?: string | undefined;
  /** This card never changes again. */
  readonly final?: true;
  readonly version: string;
  readonly seen?: string | undefined;
  readonly picture?: Picture | undefined;
}

/** The longest an answer waits for something new, and for the first picture of a view. */
const WAIT_MS = 5000;
const FIRST_MS = 1500;
/** How often the sources are asked what there is, while somebody looks. */
const REFRESH_MS = 250;
/** The longest one look waits for something new, and the longest it may take. */
const LOOK_MS = 1000;
const SOURCE_MS = 2500;
/** Pictures go on being taken this long after the last question, so the next one is there when it is asked for. */
const LINGER_MS = 1500;
const LOST_MS = 3000;
/** Vixi lets go of a tab or a window after this long: then the work is over. */
export const QUIET_MS = 90_000;
/** Work that goes on after this long gets a new card if the user has moved on from the last one. */
const PAUSE_MS = 8000;
/** The agent closed the last of its tabs. It may be about to open another. */
const CLOSED_MS = 8000;
/** Somebody who has just had an answer is still looking. */
const GLANCE_MS = 1000;
/** Cards of earlier replies whose names are remembered. */
const PAST = 100;
/** Screens a card is remembered to have been on. */
const VIEWERS = 32;

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));

const shown = ({ id, kind, title, state }: View): Shown => ({
  id,
  kind,
  title,
  ...(state === "live" ? {} : { hidden: true as const }),
});

/** The pictures of one view: one loop for everybody who looks at it, and none when nobody does. */
class Feed {
  seen: Seen | undefined;
  picture: Picture | undefined;
  state: Look["state"] = "busy";
  private until = 0;
  private isRunning = false;
  private answeredAt = 0;
  private abort = new AbortController();
  private readonly take: (seen: Seen | undefined, signal: AbortSignal) => Promise<Look>;
  private readonly changed: () => void;

  constructor(
    take: (seen: Seen | undefined, signal: AbortSignal) => Promise<Look>,
    changed: () => void,
  ) {
    this.take = take;
    this.changed = changed;
  }

  get isLost(): boolean {
    return this.isRunning && performance.now() - this.answeredAt > LOST_MS;
  }

  /** Forgets every picture, the one being taken included. */
  drop(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.seen = this.picture = undefined;
    this.state = "busy";
    this.until = 0;
  }

  /** Asks for pictures for the next `ms`, and for one at least. */
  want(ms: number): void {
    this.until = Math.max(this.until, Date.now() + ms);
    if (this.isRunning) return;
    this.isRunning = true;
    this.answeredAt = performance.now();
    void this.run().finally(() => (this.isRunning = false));
  }

  private async run(): Promise<void> {
    do {
      const { signal } = this.abort;
      const look = await this.once(signal);
      if (signal.aborted) continue;
      if (look.state !== "busy") this.answeredAt = performance.now();
      const isNew = look.state !== this.state || (look.state === "live" && !!look.picture);
      this.state = look.state;
      if (look.state !== "live") {
        if (look.state !== "busy") this.seen = this.picture = undefined;
      } else if (look.picture) {
        this.seen = { hash: look.hash, sharp: look.sharp };
        this.picture = look.picture;
      }
      if (isNew) this.changed();
      if (look.state !== "live") await sleep(look.state === "busy" ? 100 : REFRESH_MS);
    } while (Date.now() < this.until);
  }

  /** One look, which ends when it takes too long or the pictures are dropped. */
  private once(dropped: AbortSignal): Promise<Look> {
    const stop = new AbortController();
    return new Promise<Look>((resolve) => {
      const end = () => resolve({ state: "busy" });
      const timer = setTimeout(end, SOURCE_MS);
      dropped.addEventListener("abort", end, { signal: stop.signal });
      void this.take(this.seen, stop.signal)
        .then(resolve, end)
        .finally(() => clearTimeout(timer));
    }).finally(() => stop.abort());
  }
}

interface Viewer {
  /** Its question now. */
  ask: Ask;
  /** Until when it is taken to be looking. */
  until: number;
  hasMovedOn: boolean;
}

export class PreviewSession {
  private card = 0;
  /** The card has no document in the chat yet. */
  private due = false;
  /** The one the card belongs to. */
  private turn: string | undefined;
  private since = 0;
  private running = 0;
  private lastEnd = 0;
  private stack: View[] = [];
  /** The last view of a stack that has become empty, with its last picture. */
  private last: { view: Shown; seen: Seen; picture: Picture } | undefined;
  private emptySince = 0;
  /** Everything the card has had in its stack, for the line that is left of it. */
  private readonly names = new Map<string, Shown>();
  private readonly past = new Map<number, Shown[]>();
  private readonly feeds = new Map<string, Feed>();
  private readonly viewers = new Map<string, Viewer>();
  private readonly sources: readonly Source[];
  private readonly known: View[][];
  private readonly reading: Array<Promise<void> | undefined> = [];
  private refreshedAt = 0;
  private readonly waiting = new Set<() => void>();

  constructor(sources: readonly Source[]) {
    this.sources = sources;
    this.known = sources.map(() => []);
  }

  /**
   * A call that works in a tab or a window starts; the function returned ends it. If its tool can bring a card, a new `turn`
   * gets a new one. Not every client says which turn a call belongs to: then there is a new card after the last one's work
   * was over, or when the user has scrolled on from it.
   */
  begin(turn: string | undefined, brings: boolean): () => void {
    const rest = this.running ? 0 : Date.now() - this.lastEnd;
    const isNext =
      turn === undefined || this.turn === undefined
        ? rest > QUIET_MS || (rest > PAUSE_MS && this.hasMovedOn)
        : turn !== this.turn;
    if (this.card === 0 || (brings && isNext)) this.open(turn);
    this.turn ??= turn;
    this.running++;
    this.changed(true);
    let isOver = false;
    return () => {
      if (isOver) return;
      isOver = true;
      this.running--;
      this.lastEnd = Date.now();
      this.changed(true);
    };
  }

  /**
   * The card to put in the chat now: once for every card, and not before there is something to see in it. `ms`: how long to
   * wait for its first picture. 0 does not wait for one.
   */
  async claim(ms = FIRST_MS): Promise<{ card: number; views: Shown[] } | undefined> {
    const { card } = this;
    const until = Date.now() + ms;
    this.changed(true);
    for (;;) {
      await this.refresh();
      if (!this.due || card !== this.card) return undefined;
      const view = this.current;
      const feed = view?.state === "live" ? this.feed(view) : undefined;
      if (view && (!feed || feed.picture || ms === 0)) {
        this.due = false;
        return { card, views: [...this.names.values()] };
      }
      feed?.want(LINGER_MS);
      if (Date.now() >= until) return undefined;
      await this.change(REFRESH_MS);
    }
  }

  /** Waits for something the asker does not have yet. */
  async look(ask: Ask): Promise<Answer> {
    const start = Date.now();
    const viewer = this.viewers.get(ask.viewer) ?? { ask, until: 0, hasMovedOn: false };
    const isCard = ask.card !== undefined && ask.card === this.card;
    viewer.ask = ask;
    viewer.hasMovedOn = ask.left === "scrolled";
    if (isCard) this.viewers.set(ask.viewer, viewer);
    if (this.viewers.size > VIEWERS) this.viewers.delete(this.viewers.keys().next().value!);
    this.changed();
    for (;;) {
      await Promise.race([this.refresh(), sleep(REFRESH_MS)]);
      const answer = this.answer(ask);
      const waited = Date.now() - start;
      const isNew = answer.version !== ask.version || answer.picture !== undefined;
      const isEarly = answer.state === "live" && !answer.seen && waited < FIRST_MS;
      const isEnd = answer.final || ask.left || viewer.ask !== ask || waited >= WAIT_MS;
      if (viewer.ask === ask)
        viewer.until = ask.left || answer.state === "done" ? 0 : Date.now() + GLANCE_MS;
      if (isEnd || (isNew && !isEarly)) return answer;
      await this.change(REFRESH_MS);
    }
  }

  /** Whether somebody has the live card before them. The floating window is for when nobody does. */
  get isWatched(): boolean {
    return [...this.viewers.values()].some((v) => Date.now() < v.until);
  }

  /** The card was looked at, and the user has scrolled on. */
  private get hasMovedOn(): boolean {
    return !this.isWatched && [...this.viewers.values()].some((v) => v.hasMovedOn);
  }

  async show(id: string): Promise<void> {
    await this.sourceOf(id)?.show?.(id);
  }

  private sourceOf(id: string): Source | undefined {
    return this.sources[this.known.findIndex((views) => views.some((v) => v.id === id))];
  }

  private open(turn: string | undefined): void {
    if (this.card) this.past.set(this.card, [...this.names.values()]);
    if (this.past.size > PAST) this.past.delete(this.past.keys().next().value!);
    this.card++;
    this.turn = turn;
    this.due = true;
    this.since = Date.now();
    this.stack = [];
    this.last = undefined;
    this.names.clear();
    this.viewers.clear();
  }

  private get current(): View | undefined {
    return this.stack.reduce<View | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);
  }

  private answer(ask: Ask): Answer {
    if (ask.card !== undefined && ask.card !== this.card)
      return { state: "done", views: this.past.get(ask.card) ?? [], final: true, version: "final" };
    const rest = this.running ? 0 : Date.now() - this.lastEnd;
    const isClosed = !this.stack.length && (!this.last || Date.now() - this.emptySince > CLOSED_MS);
    if (this.card === 0 || rest > QUIET_MS || (this.running === 0 && isClosed))
      return versioned({ state: "done", views: [...this.names.values()] });
    const { current, last } = this;
    if (!current) {
      if (!last) return versioned({ state: "idle", views: [] });
      const { view, seen, picture } = last;
      const about = { state: "idle", views: [view], view: view.id, current: view.id } as const;
      return withPicture(about, view.id, seen, picture, ask);
    }
    const view = this.stack.find((v) => v.id === ask.view) ?? current;
    const about = { views: this.stack.map(shown), view: view.id, current: current.id };
    if (view.state !== "live") return versioned({ state: view.state, ...about });
    const feed = this.feed(view);
    feed.want(ask.small ? 0 : LINGER_MS);
    if (feed.state === "held" || feed.state === "private")
      return versioned({ state: feed.state, ...about });
    return withPicture(
      { state: feed.isLost ? "lost" : "live", ...about },
      view.id,
      feed.seen,
      feed.picture,
      ask,
    );
  }

  private feed({ id }: View): Feed {
    let feed = this.feeds.get(id);
    if (!feed) {
      const source = this.sourceOf(id);
      feed = new Feed(
        async (seen, signal) =>
          source ? source.look(id, seen, LOOK_MS, signal) : { state: "gone" as const },
        () => this.changed(),
      );
      this.feeds.set(id, feed);
    }
    return feed;
  }

  private changed(isStale = false): void {
    if (isStale) this.refreshedAt = 0;
    for (const wake of [...this.waiting]) wake();
  }

  private change(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      this.waiting.add(wake);
    });
  }

  private async refresh(): Promise<void> {
    if (Date.now() - this.refreshedAt >= REFRESH_MS) {
      this.refreshedAt = Date.now();
      // Each for itself: one that is slow does not hold up the others.
      for (const i of this.sources.keys())
        this.reading[i] ??= this.read(i).finally(() => (this.reading[i] = undefined));
    }
    await Promise.all(this.reading);
  }

  private async read(i: number): Promise<void> {
    const late = new Promise<undefined>((resolve) => void setTimeout(resolve, SOURCE_MS));
    const views = await Promise.race([this.sources[i]!.views().catch(() => undefined), late]);
    if (!views) return;
    this.known[i] = views;
    this.arrange();
  }

  private arrange(): void {
    const before = this.current;
    const used = new Map(
      this.known
        .flat()
        .filter((view) => view.at >= this.since)
        .sort((a, b) => a.at - b.at)
        .map((view) => [view.id, view]),
    );
    // In the order in which they were first used: the stack does not move under the user's hand.
    const kept = this.stack.flatMap(({ id }) => used.get(id) ?? []);
    const added = [...used.values()].filter(({ id }) => !this.stack.some((view) => view.id === id));
    this.stack = [...kept, ...added];
    if (this.stack.length) this.last = undefined;
    else if (before) {
      const { seen, picture } = this.feeds.get(before.id) ?? {};
      this.emptySince = Date.now();
      this.last =
        before.state === "live" && seen && picture
          ? { view: shown(before), seen, picture }
          : undefined;
    }
    for (const view of this.stack) {
      this.names.set(view.id, shown(view));
      if (view.state !== "live") this.feeds.get(view.id)?.drop();
    }
    for (const [id, feed] of this.feeds) if (!used.has(id)) (feed.drop(), this.feeds.delete(id));
    this.changed();
  }
}

function versioned(answer: Omit<Answer, "version">): Answer {
  const version = createHash("sha1")
    .update(JSON.stringify(answer))
    .digest("base64url")
    .slice(0, 10);
  return { ...answer, version };
}

/** The picture goes along if the asker does not have it. Two views may look the same, so its name has the view in it. */
function withPicture(
  about: Omit<Answer, "version">,
  id: string,
  seen: Seen | undefined,
  picture: Picture | undefined,
  ask: Ask,
): Answer {
  const name = seen && `${id}.${seen.hash}${seen.sharp ? ".sharp" : ""}`;
  return { ...versioned(about), seen: name, ...(name === ask.seen ? {} : { picture }) };
}
