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
  /** When the last call that used it started (Date.now). */
  readonly at: number;
  /** held: the user has it. private: it shows something Vixi may not read. */
  readonly state: "live" | "held" | "private";
  /** Of a tab that is the one on top in its window: where on the screen that is, as left, top, width and height. */
  readonly bounds?: Bounds;
}

export type Bounds = readonly [number, number, number, number];

export interface Picture {
  readonly mime: "image/jpeg" | "image/png";
  readonly data: string;
  /** How wide the tab or window is on its own screen, in points. The picture may have several pixels for each. */
  readonly width?: number;
  /** The radius of the window's corners, as a part of its width. */
  readonly corner?: number;
  /** For the source: when it was taken. */
  readonly era?: string;
}

/** Which picture somebody has. `sharp`: the one that follows once nothing moves, with every pixel. */
export interface Seen {
  readonly hash: string;
  readonly sharp: boolean;
}

/**
 * What a view looks like now. Without `picture` it still looks as in `seen`. busy: no telling at the moment. gone: it has
 * been closed. One that is there but not a view any more is busy, until the list is without it.
 */
export type Look =
  | (Seen & {
      readonly state: "live";
      readonly picture?: Picture;
      /** What the agent is doing there at the moment, in words, as the tab or window itself says. */
      readonly doing?: string;
    })
  | { readonly state: "held" | "private" | "gone" | "busy" };

/** Answered when the view no longer looks like `seen`, at the latest after `ms`. */
export interface Wish {
  readonly seen?: Seen | undefined;
  readonly ms: number;
  /** Nobody sees more pixels than this across: while things move, a picture has no more. The one that follows has them all. */
  readonly px: number;
}

/** What there is, and which of those there were have been closed. One that is in neither, somebody else has now. */
export interface Listing {
  readonly views: readonly View[];
  readonly closed: readonly string[];
}

export interface Source {
  /** When it fails or takes too long, what it said last stands. */
  views(): Promise<Listing>;
  look(id: string, wish: Wish, signal: AbortSignal): Promise<Look>;
  /** Brings the real tab or window to the front. */
  show?(id: string): Promise<void>;
}

export interface Shown {
  readonly id: string;
  readonly kind: View["kind"];
  readonly title: string;
  /** No picture of it may be on any screen now: the user has it, or it shows something private. */
  readonly hidden?: "held" | "private";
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
  /** The views it has a picture of, be it an old one or a small one. */
  readonly has?: readonly string[];
  /** The longest it waits for that. */
  readonly ms?: number;
  /** How many pixels across it can show. */
  readonly px?: number | undefined;
  /** One picture now and then, for a small one among others. */
  readonly small?: boolean;
  /** It can show the last picture once the work is over. Cards from before 1.5.3 would ask for it again and again. */
  readonly last?: boolean;
  /** The card has gone out of sight: with its whole chat, or because the user has scrolled on. */
  readonly left?: "hidden" | "scrolled" | undefined;
}

export interface Answer {
  /** idle: the agent has closed everything, just now. lost: no picture for a while. done: the work is over. */
  readonly state: "live" | "held" | "private" | "idle" | "lost" | "done";
  readonly views: readonly Shown[];
  /** The view shown, and the one the agent is in. When the work is over, the one whose last picture stays, if there is one. */
  readonly view?: string | undefined;
  readonly current?: string | undefined;
  /** What the agent is doing in the view shown. */
  readonly doing?: string | undefined;
  /**
   * Those of the views the asker has a picture of that have been closed: it may stay until the next is there. One of any
   * other view that is not in `views`, or is hidden there, may not: somebody else has it now.
   */
  readonly closed?: readonly string[];
  /** This card never changes again. */
  readonly final?: true;
  readonly version: string;
  readonly seen?: string | undefined;
  readonly picture?: Picture | undefined;
}

/** What the floating window goes by. */
export interface Glance {
  readonly card: number;
  /** The work is over. */
  readonly isOver: boolean;
  /** Somebody has the card before them. */
  readonly isWatched: boolean;
  /** What the agent is in, if that may be shown, and its place in the stack, from 1. */
  readonly view?: View & { readonly place: number; readonly count: number };
}

/** The longest an answer waits for something new, and for the first picture of a view. */
const WAIT_MS = 5000;
const FIRST_MS = 1500;
/** A tab or a window that a call has used is known this long after its end. */
const SETTLED_MS = 350;
/** How often the sources are asked what there is, while somebody looks. */
const REFRESH_MS = 250;
/** The longest one look waits for something new, and the longest it may take. */
const LOOK_MS = 1000;
const SOURCE_MS = 2500;
/**
 * Pictures go on being taken this long after the last question, so the next one is there when it is asked for. The last
 * one is kept as long again, and then forgotten: who comes back later must not see what was there before.
 */
const LINGER_MS = 1500;
const LOST_MS = 3000;
/** For somebody who does not say how many pixels they can show. */
const PX = 1600;
/** Vixi lets go of a tab or a window after this long: then the work is over. */
export const QUIET_MS = 90_000;
/** Work that goes on after this long gets a new card if the user has moved on from the last one. */
const PAUSE_MS = 8000;
/** The agent closed the last of its tabs. It may be about to open another: the card stays as it is. */
const CLOSED_MS = 8000;
/** Somebody who has just had an answer is still looking. Who has all of them open asks once a second. */
const GLANCE_MS = 1500;
/** Cards of earlier replies whose names are remembered, and those of them whose last picture is. */
const PAST = 100;
const PAST_PICTURES = 20;
/**
 * The picture that stays when the work is over is taken this long after a call, if no other has started: soon, as the next
 * reply may be near, and again when the page has had time to finish. It is small, and none is kept that is not.
 */
const LAST_AT_MS = [1000, 5000];
/** A browser may need seconds before it sends the first picture of a page: until there is one, it is asked again. */
const LAST_AGAIN_MS = 2000;
const LAST_MS = 300;
const LAST_PX = 1200;
const LAST_SIZE = 1_000_000;
/** How often it is checked that it may stay, until the work is over. */
const WATCH_MS = 500;
/** Screens a card is remembered to have been on. */
const VIEWERS = 32;

/** What nobody reads: the viewer has gone, or asked something else. */
const NOTHING: Answer = { state: "done", views: [], version: "" };

const sleep = (ms: number) => new Promise<void>((resolve) => void setTimeout(resolve, ms));

/** The pictures of one view: one loop for everybody who looks at it, and none when nobody does. */
class Feed {
  picture: Picture | undefined;
  /** What it is a picture of, as `Seen`. */
  name: string | undefined;
  /** What the agent was doing when it was last looked at. */
  doing: string | undefined;
  state: Look["state"] = "busy";
  /** Why nobody may see it, for as long as no look has found otherwise, however long nobody asks. */
  hidden: Shown["hidden"];
  private seen: Seen | undefined;
  private until = 0;
  /** Who looks, until when, and how many pixels across they can show. */
  private readonly askers = new Map<string, { readonly until: number; readonly px: number }>();
  private isRunning = false;
  private startedAt = 0;
  private answeredAt = 0;
  /** When the last look began that could tell what it looks like, and when it ended (Date.now). */
  askedAt = 0;
  private heardAt = 0;
  private forget: ReturnType<typeof setTimeout> | undefined;
  private abort = new AbortController();
  /** The next look is for the picture that stays. */
  private isLastDue = false;
  private readonly take: (wish: Wish, signal: AbortSignal) => Promise<Look>;
  private readonly changed: () => void;
  private readonly keep: (picture: Picture) => void;

  constructor(
    take: (wish: Wish, signal: AbortSignal) => Promise<Look>,
    changed: () => void,
    keep: (picture: Picture) => void,
  ) {
    this.take = take;
    this.changed = changed;
    this.keep = keep;
  }

  get isLost(): boolean {
    return this.isRunning && performance.now() - this.answeredAt > LOST_MS;
  }

  /**
   * Whether the picture may be given to somebody who asked at that time. One that is left from before may show what is
   * private by now, as nobody has looked since, or the last look has failed.
   */
  isSure(since: number): boolean {
    return this.state !== "busy" && this.heardAt >= Math.min(since, this.startedAt);
  }

  /** Nobody has looked for a while: forgets every picture, the one being taken included. */
  private rest(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.seen = this.picture = this.name = this.doing = undefined;
    this.state = "busy";
    this.until = 0;
    this.askers.clear();
  }

  /** Somebody has come back: the picture from before counts only once a new look has said that it is still right. */
  again(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.heardAt = 0;
  }

  drop(): void {
    this.rest();
    this.hidden = undefined;
  }

  /** Asks for pictures for the next `ms`, and for one at least. */
  want(asker: string, ms: number, px = PX): void {
    const until = Date.now() + ms;
    this.askers.delete(asker);
    this.askers.set(asker, { until, px });
    this.until = Math.max(this.until, until);
    clearTimeout(this.forget);
    this.forget = setTimeout(() => this.rest(), this.until - Date.now() + LINGER_MS);
    this.start();
  }

  /** Takes the picture that stays. In the same loop: a tab has one size of pictures at a time. */
  wantLast(): void {
    this.isLastDue = true;
    this.start();
  }

  private start(): void {
    if (this.isRunning) return;
    this.isRunning = true;
    this.startedAt = Date.now();
    this.answeredAt = performance.now();
    void this.run().finally(() => (this.isRunning = false));
  }

  /** Of all who look, the one with the most pixels counts. Of those who no longer do, the last if there is nobody else. */
  private get px(): number {
    for (const [asker, { until }] of this.askers)
      if (until < Date.now() && this.askers.size > 1) this.askers.delete(asker);
    return Math.max(...[...this.askers.values()].map(({ px }) => px));
  }

  private async run(): Promise<void> {
    do {
      const { signal } = this.abort;
      const askedAt = Date.now();
      const isFirst = this.heardAt < this.startedAt;
      const isLast = this.isLastDue;
      this.isLastDue = false;
      // Whether it still looks like the picture from before has to be known at once.
      const ms = isFirst && this.seen ? 0 : LOOK_MS;
      let look = await this.once(
        isLast ? { ms: LAST_MS, px: LAST_PX } : { seen: this.seen, ms, px: this.px },
        signal,
      );
      if (signal.aborted) continue;
      // Whoever is looking goes on with the pictures they have.
      if (isLast && (look.state === "live" || look.state === "busy")) {
        if (look.state !== "live" || !look.picture) continue;
        this.askedAt = askedAt;
        this.answeredAt = performance.now();
        this.hidden = undefined;
        this.keep(look.picture);
        this.changed();
        continue;
      }
      // It has changed, and there is no picture of it that could be sent.
      if (look.state === "live" && !look.picture && look.hash !== this.seen?.hash)
        look = { state: "busy" };
      if (look.state !== "busy") {
        this.askedAt = askedAt;
        this.answeredAt = performance.now();
        this.heardAt = Date.now();
      }
      const isNew =
        look.state !== this.state ||
        (look.state === "live" &&
          (isFirst || look.picture !== undefined || look.doing !== this.doing));
      this.state = look.state;
      if (look.state === "held" || look.state === "private") this.hidden = look.state;
      if (look.state === "live") {
        this.hidden = undefined;
        const { hash, sharp, picture } = look;
        if (picture) [this.picture, this.name] = [picture, `${hash}${sharp ? ".sharp" : ""}`];
        // Sharp without a picture: it is too large to send, and must not be asked for again.
        this.seen = { hash, sharp };
        this.doing = look.doing;
      } else if (look.state !== "busy")
        this.seen = this.picture = this.name = this.doing = undefined;
      if (isNew) this.changed();
      if (look.state !== "live") await sleep(look.state === "busy" ? 100 : REFRESH_MS);
    } while (Date.now() < this.until);
  }

  /** One look, which ends when it takes too long or the pictures are dropped. */
  private once(wish: Wish, dropped: AbortSignal): Promise<Look> {
    const stop = new AbortController();
    return new Promise<Look>((resolve) => {
      const end = () => resolve({ state: "busy" });
      const timer = setTimeout(end, SOURCE_MS);
      dropped.addEventListener("abort", end, { signal: stop.signal });
      void this.take(wish, stop.signal)
        .then(resolve, end)
        .finally(() => clearTimeout(timer));
    }).finally(() => stop.abort());
  }
}

/** The picture that stays of a card. */
interface Last {
  /** As it was last listed. */
  view: View;
  readonly picture: Picture;
  /** As `Seen`. */
  readonly name: string;
  /** Vixi has let go of the view because nothing was done there any more. Nobody had taken it until then. */
  isLetGo?: boolean;
}

/** What is left of a card. */
interface Past {
  readonly views: readonly Shown[];
  last?: Last | undefined;
  /** The views whose picture may stay with whoever has one. */
  readonly staying: readonly string[];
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
  /** No call for a while, since the card was made: this may be another reply. */
  private hasPaused = false;
  private lastEnd = 0;
  private stack: View[] = [];
  /** The one in it that was used last. */
  private latest: string | undefined;
  /** The last view of a stack that has become empty. */
  private last: Shown | undefined;
  private emptySince = 0;
  /** Views that a look found gone, and when they had last been used: the lists may go on naming them for a while. */
  private readonly gone = new Map<string, number>();
  /** Views of this card that have been closed while they could be seen. */
  private readonly closed = new Set<string>();
  /** Everything the card has had in its stack, for the line that is left of it. */
  private readonly names = new Map<string, Shown>();
  private readonly past = new Map<number, Past>();
  /** What stays of this card, as far as is known now. In memory only. */
  private kept: Last | undefined;
  /** Which picture that stays is wanted, and which there is: after which call, how long after it, and of what. */
  private keepFor = "";
  private keptFor = "";
  private keepAskedAt = 0;
  /** The view that somebody has picked on the card. */
  private picked: string | undefined;
  private watching: ReturnType<typeof setInterval> | undefined;
  private readonly feeds = new Map<string, Feed>();
  private readonly viewers = new Map<string, Viewer>();
  private readonly sources: readonly Source[];
  private readonly known: (readonly View[])[];
  /** When each source was asked for the last list it has given. */
  private readonly heardAt: number[];
  private readonly reading: Array<Promise<void> | undefined> = [];
  private refreshedAt = 0;
  private readonly waiting = new Set<() => void>();

  constructor(sources: readonly Source[]) {
    this.sources = sources;
    this.known = sources.map(() => []);
    this.heardAt = sources.map(() => 0);
  }

  /**
   * A call that works in a tab or a window starts, for `card`, until `end`. If its tool can bring a card, a new `turn` gets
   * a new one. Not every client says which turn a call belongs to: then there is a new card after the last one's work was
   * over, or when the user has scrolled on from it.
   */
  begin(turn: string | undefined, brings: boolean): { card: number; end: () => void } {
    const rest = this.running ? 0 : Date.now() - this.lastEnd;
    this.hasPaused ||= rest > PAUSE_MS;
    const isNext =
      turn !== undefined && this.turn !== undefined
        ? turn !== this.turn
        : rest > QUIET_MS || (this.turn === undefined && this.hasPaused && this.hasMovedOn);
    if (this.card === 0 || (brings && isNext)) this.open(turn);
    this.turn ??= turn;
    this.running++;
    this.watching ??= setInterval(() => void this.watch(), WATCH_MS);
    // No reason for the server to go on when its client has gone.
    this.watching.unref();
    this.changed(true);
    let isOver = false;
    const end = () => {
      if (isOver) return;
      isOver = true;
      this.running--;
      this.lastEnd = Date.now();
      this.changed(true);
    };
    return { card: this.card, end };
  }

  /**
   * The card to put in the chat now: once for every card, and not before there is something in it. `isBlank`: its first
   * picture may come later. Whoever takes the question back leaves the card for the next one.
   */
  async claim(
    card = this.card,
    { isBlank = false, signal }: { isBlank?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<{ card: number; views: Shown[] } | undefined> {
    const start = Date.now();
    this.changed(true);
    for (;;) {
      await this.refresh();
      if (!this.due || card !== this.card || signal?.aborted) return undefined;
      const view = this.current;
      const feed = view?.state === "live" ? this.feed(view) : undefined;
      const isLate = Date.now() >= start + FIRST_MS;
      // The user has it, or it is private. If only its pictures say so, that may have been before this call.
      const isHidden = view !== undefined && this.stateOf(view) !== "live";
      if (isHidden && !isBlank && (isLate || !feed || feed.askedAt >= start)) return undefined;
      // Whatever the call did, it was nothing that can be seen.
      const isNothing =
        !view && !this.running && this.heardAt.every((at) => at >= start + SETTLED_MS);
      // A page may take long to draw itself: rather a card without a picture than none for the whole reply.
      if (view && (isBlank || feed?.picture || (feed && !isHidden && isLate))) {
        this.due = false;
        return { card, views: [...this.names.values()] };
      }
      if (isLate || isNothing) return undefined;
      feed?.want("", LINGER_MS);
      await this.change(REFRESH_MS);
    }
  }

  /** Waits for something the asker does not have yet. `signal`: the asker has gone. */
  async look(ask: Ask, signal?: AbortSignal): Promise<Answer> {
    const start = Date.now();
    const { ms = WAIT_MS } = ask;
    signal?.addEventListener("abort", () => this.changed(), { once: true });
    const viewer = this.viewers.get(ask.viewer) ?? { ask, until: 0, hasMovedOn: false };
    viewer.ask = ask;
    if (ask.left !== "hidden") viewer.hasMovedOn = ask.left === "scrolled";
    if (ask.left) viewer.until = 0;
    if (ask.card === undefined || ask.card === this.card) this.viewers.set(ask.viewer, viewer);
    if (this.viewers.size > VIEWERS) this.viewers.delete(this.viewers.keys().next().value!);
    if (ask.card === this.card && !ask.left && !ask.small) this.picked = ask.view;
    if (ask.card === this.card && !ask.left && start > viewer.until)
      for (const feed of this.feeds.values()) feed.again();
    this.changed();
    await this.refresh();
    while (viewer.ask === ask && !ask.left && !signal?.aborted) {
      const answer = this.answer(ask, start);
      const waited = Date.now() - start;
      const isNew = answer.version !== ask.version || answer.picture !== undefined;
      // The first picture of a view comes with the news of it, unless the one the asker has must go.
      const isEarly =
        answer.state === "live" &&
        !answer.seen &&
        waited < Math.min(FIRST_MS, ms) &&
        (ask.has ?? []).every((id) => this.mayKeep(id));
      const isCard = ask.card !== undefined && answer.state !== "done";
      viewer.until = isCard ? Date.now() + GLANCE_MS : 0;
      if (answer.final || waited >= ms || (isNew && !isEarly)) return answer;
      // Once the work is over there is nothing new until a call starts, which wakes this.
      if (!this.isOver) void this.refresh();
      await this.change(Math.min(REFRESH_MS, ms - waited));
    }
    if (viewer.ask === ask) viewer.until = 0;
    return NOTHING;
  }

  /** Whether the last picture of a view may stay until there is another: no one else has the view. */
  mayKeep(id: string): boolean {
    const view = this.stack.find((v) => v.id === id);
    if (view) return this.stateOf(view) === "live";
    return this.closed.has(id) || (this.kept?.view.id === id && this.kept.isLetGo === true);
  }

  /** Until the work is over: takes the picture that stays, and sees to it that there is none that may not. */
  private async watch(): Promise<void> {
    if (this.isOver) {
      clearInterval(this.watching);
      this.watching = undefined;
      return;
    }
    await this.refresh();
    // Whoever looks next still hears what there is now.
    this.refreshedAt = 0;
    const { front } = this;
    const rest = this.running ? 0 : Date.now() - this.lastEnd;
    const count = LAST_AT_MS.filter((ms) => rest >= ms).length;
    const name = `${this.lastEnd}.${count}.${front?.id}`;
    if (!front || !count || name === this.keptFor) return;
    if (name === this.keepFor && Date.now() - this.keepAskedAt < LAST_AGAIN_MS) return;
    const feed = this.feed(front);
    // If only a look has said that it may not be seen, one may say otherwise once the agent has been there again.
    if (front.state !== "live" || (feed.hidden && front.at <= feed.askedAt)) return;
    this.keepFor = name;
    this.keepAskedAt = Date.now();
    feed.wantLast();
  }

  /** The views whose picture may stay where it is when the work is over. None if the user has the one that is shown. */
  private get staying(): string[] {
    const { front } = this;
    if (front && this.stateOf(front) !== "live") return [];
    return [...this.names.keys()].filter((id) => this.mayKeep(id));
  }

  /** What the user has now, what is private, and what somebody else has leaves no picture. */
  private review(): void {
    const { kept, front } = this;
    if (!kept) return;
    const { id, at } = kept.view;
    const view = this.stack.find((v) => v.id === id);
    if (view) kept.view = view;
    // Vixi lets go of a view only so long after its last call. One that is gone sooner, somebody has taken.
    else if (!this.closed.has(id)) kept.isLetGo ||= Date.now() - at >= QUIET_MS;
    if (!this.mayKeep(id) || (front && this.stateOf(front) !== "live")) this.kept = undefined;
  }

  /** What there is to see. No picture is taken for that, except to find out whether a view may be seen again. */
  async glance(): Promise<Glance> {
    await this.refresh();
    const { card, isWatched, isOver, current: view } = this;
    if (isOver || !view || this.stateOf(view) !== "live") {
      // If only a look has said so, only a look can say otherwise: one, once the agent has been there again.
      if (!isOver && view?.state === "live" && view.at > this.feed(view).askedAt)
        this.feed(view).want("", 0);
      return { card, isOver, isWatched };
    }
    const place = this.stack.indexOf(view) + 1;
    return { card, isOver, isWatched, view: { ...view, place, count: this.stack.length } };
  }

  /** Whether somebody has the live card before them. The floating window is for when nobody does. */
  private get isWatched(): boolean {
    return [...this.viewers.values()].some((v) => Date.now() < v.until);
  }

  private get isOver(): boolean {
    return !this.running && Date.now() - this.lastEnd > QUIET_MS;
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
    if (this.card) this.past.set(this.card, this.left);
    if (this.past.size > PAST) this.past.delete(this.past.keys().next().value!);
    const pictured = [...this.past.values()].filter(({ last }) => last);
    if (pictured.length > PAST_PICTURES) pictured[0]!.last = undefined;
    this.kept = this.picked = undefined;
    this.card++;
    this.turn = turn;
    this.due = true;
    this.hasPaused = false;
    this.since = Date.now();
    this.stack = [];
    this.last = undefined;
    this.closed.clear();
    this.names.clear();
    this.viewers.clear();
    for (const feed of this.feeds.values()) feed.drop();
    this.feeds.clear();
  }

  private get current(): View | undefined {
    return this.stack.find(({ id }) => id === this.latest);
  }

  /** What the card shows: the one that somebody has picked, or else the one the agent is in. */
  private get front(): View | undefined {
    return this.stack.find(({ id }) => id === this.picked) ?? this.current;
  }

  /** What is left of this card, should its work be over now. */
  private get left(): Past {
    return { views: [...this.names.values()], last: this.kept, staying: this.staying };
  }

  /** The work is over. The last picture stays if it may, and otherwise the names do. */
  private done(ask: Ask, { views, last, staying }: Past, isFinal = false): Answer {
    const final = isFinal ? ({ final: true } as const) : {};
    const about = { state: "done" as const, views, ...final };
    if (!ask.last) return versioned(about);
    if (!last) {
      // The session has none yet, but the card may.
      const view = ask.has?.find((id) => staying.includes(id));
      return versioned({ ...about, ...(view ? { view } : {}) });
    }
    const { view, picture, name: seen } = last;
    const answer = versioned({ ...about, view: view.id });
    return { ...answer, seen, ...(seen === ask.seen ? {} : { picture }) };
  }

  private answer(ask: Ask, start: number): Answer {
    if (ask.card !== undefined && ask.card !== this.card)
      return this.done(ask, this.past.get(ask.card) ?? { views: [], staying: [] }, true);
    const { current } = this;
    const last = Date.now() - this.emptySince < CLOSED_MS ? this.last : undefined;
    if (this.isOver || !(current ?? last)) return this.done(ask, this.left);
    const isHere = (id: string) => this.stack.some((view) => view.id === id);
    const closed = (ask.has ?? []).filter((id) => !isHere(id) && this.mayKeep(id));
    if (!current) {
      // Of several that were closed, the one that is on the screen.
      const id = closed[0] ?? last!.id;
      const { kind, title } = this.names.get(id)!;
      const views = [{ id, kind, title }];
      return { ...versioned({ state: "idle", views, view: id, current: id }), closed };
    }
    const view = this.stack.find((v) => v.id === ask.view) ?? current;
    const feed = view.state === "live" ? this.feed(view) : undefined;
    feed?.want(ask.viewer, ask.small ? 0 : LINGER_MS, ask.px);
    const about = {
      views: this.stack.map((v) => this.shown(v)),
      view: view.id,
      current: current.id,
    };
    const state = this.stateOf(view);
    if (!feed || state !== "live") return { ...versioned({ state, ...about }), closed };
    // Two views may look the same.
    const name = feed.name && `${view.id}.${feed.name}`;
    // While there is no picture, whoever has the last one keeps it. A small one is asked about only now and then, so
    // that has to wait for a look.
    const isKept = !ask.small && feed.state === "busy" && name === ask.seen;
    const seen = isKept || feed.isSure(start) ? name : undefined;
    // Of what cannot be seen now nobody knows what is being done there.
    const doing = seen && feed.state === "live" && !feed.isLost && feed.doing;
    const answer = versioned({
      state: feed.isLost ? "lost" : "live",
      ...about,
      ...(doing ? { doing } : {}),
    });
    return {
      ...answer,
      closed,
      seen,
      ...(!seen || seen === ask.seen ? {} : { picture: feed.picture }),
    };
  }

  private shown(view: View): Shown {
    const { id, kind, title } = view;
    const state = this.stateOf(view);
    return { id, kind, title, ...(state === "live" ? {} : { hidden: state }) };
  }

  /** Its pictures may know sooner than the list. */
  private stateOf({ id, state }: View): View["state"] {
    return this.feeds.get(id)?.hidden ?? state;
  }

  private feed({ id }: View): Feed {
    let feed = this.feeds.get(id);
    if (!feed) {
      const source = this.sourceOf(id);
      const take = async (wish: Wish, signal: AbortSignal): Promise<Look> =>
        source ? source.look(id, wish, signal) : { state: "gone" };
      const changed = () => {
        if (mine.state !== "gone") return this.changed();
        this.close(id);
        this.gone.set(id, this.stack.find((view) => view.id === id)?.at ?? 0);
        this.arrange();
      };
      const mine: Feed = new Feed(take, changed, (picture) => {
        const view = this.stack.find((one) => one.id === id);
        this.keptFor = this.keepFor;
        if (view && this.stateOf(view) === "live" && picture.data.length <= LAST_SIZE)
          this.kept = { view, picture, name: `${id}.last.${Date.now()}` };
      });
      feed = mine;
      this.feeds.set(id, feed);
    }
    return feed;
  }

  private changed(isStale = false): void {
    if (isStale) this.refreshedAt = 0;
    this.review();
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

  /** Asks the sources what there is, unless they were asked just now. Resolves with the first new answer. */
  private async refresh(): Promise<void> {
    const before = [...this.reading];
    if (Date.now() - this.refreshedAt >= REFRESH_MS) {
      this.refreshedAt = Date.now();
      for (const i of this.sources.keys())
        this.reading[i] ??= this.read(i).finally(() => (this.reading[i] = undefined));
    }
    // One that is slow holds nobody up who has something to see.
    const asked = this.reading.filter((r, i) => r && (r !== before[i] || !this.stack.length));
    if (asked.length) await Promise.race([...asked, sleep(REFRESH_MS)]);
  }

  private async read(i: number): Promise<void> {
    const at = Date.now();
    const late = new Promise<undefined>((resolve) => void setTimeout(resolve, SOURCE_MS));
    const list = await Promise.race([this.sources[i]!.views().catch(() => undefined), late]);
    if (!list) return;
    this.heardAt[i] = at;
    this.known[i] = list.views;
    for (const id of list.closed) this.close(id);
    this.arrange();
  }

  /** What the user had, or was private, stays out of sight. */
  private close(id: string): void {
    if (this.stack.some((view) => view.id === id && this.stateOf(view) === "live"))
      this.closed.add(id);
  }

  private arrange(): void {
    const before = this.current && this.shown(this.current);
    const listed = this.known.flat();
    for (const id of this.gone.keys())
      if (!listed.some((view) => view.id === id)) this.gone.delete(id);
    const used = new Map(
      listed
        .filter(({ id, at }) => at >= this.since && at > (this.gone.get(id) ?? 0))
        .sort((a, b) => a.at - b.at)
        .map((view) => [view.id, view]),
    );
    // In the order in which they were first used: the stack does not move under the user's hand.
    const kept = this.stack.flatMap(({ id }) => used.get(id) ?? []);
    const added = [...used.values()].filter(({ id }) => !this.stack.some((view) => view.id === id));
    this.stack = [...kept, ...added];
    // One call may have used several: the sources name the last one last.
    this.latest = [...used.keys()].at(-1);
    if (this.stack.length) this.last = undefined;
    else if (before) {
      this.emptySince = Date.now();
      // If it was not closed, the user has it.
      this.last = before.hidden || !this.closed.has(before.id) ? undefined : before;
    }
    for (const view of this.stack) {
      this.closed.delete(view.id);
      if (view.state !== "live") this.feeds.get(view.id)?.drop();
      this.names.set(view.id, this.shown(view));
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
