/**
 * Test questions with known answers. The coordinator slips them in among real chats, in the same shape,
 * so a device that returns junk instead of running a model cannot keep its credits. They are easy on
 * purpose: the smallest model should get nearly all of them right.
 */
export interface SpotCheck { question: string; passes(reply: string): boolean }

const CAPITALS: Record<string, string> = { France: "Paris", Italy: "Rome", Spain: "Madrid", Germany: "Berlin", Japan: "Tokyo", Egypt: "Cairo", Greece: "Athens", Portugal: "Lisbon", England: "London", Russia: "Moscow", China: "Beijing", Canada: "Ottawa", Ireland: "Dublin", Austria: "Vienna", Poland: "Warsaw", Norway: "Oslo", Sweden: "Stockholm", Cuba: "Havana", Peru: "Lima", "South Korea": "Seoul" };
const OPPOSITES: Record<string, string> = { hot: "cold", up: "down", left: "right", day: "night", black: "white", open: "closed?", wet: "dry", happy: "sad", yes: "no", north: "south", summer: "winter", empty: "full" };
const ANIMALS = ["tiger", "horse", "rabbit", "elephant", "dolphin", "monkey", "sheep", "eagle", "lion", "frog", "cow", "wolf"];
const THINGS = ["chair", "spoon", "hammer", "window", "bottle", "shoe", "pencil", "table", "clock", "ladder", "cup", "lamp", "brick", "sofa"];

const where = (reply: string, word: string) => { const i = reply.search(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "iu")); return i < 0 ? Infinity : i; };
const has = (reply: string, word: string) => where(reply, word) < Infinity;
/** The part people would read: after any thinking, and short enough that it is not a list of every possible answer. */
const answerOf = (reply: string) => { const i = reply.lastIndexOf("</think>"); return i >= 0 ? reply.slice(i + 8) : reply; };

export function spotCheck(random: () => number = Math.random): SpotCheck {
  const int = (a: number, b: number) => a + Math.floor(random() * (b - a + 1)), pick = <T>(xs: readonly T[]) => xs[int(0, xs.length - 1)];
  const make = (question: string, ok: (a: string) => boolean): SpotCheck => ({ question, passes: (r) => { const a = answerOf(r); return a.length <= 600 && ok(a); } });
  switch (int(0, 3)) {
    case 0: { const a = int(11, 39), b = int(3, 9); return make(pick([`What is ${a} + ${b}?`, `whats ${a} plus ${b}`, `Can you add ${a} and ${b} for me?`, `I have ${a} apples and buy ${b} more. How many do I have?`]), (r) => has(r, String(a + b))); }
    case 1: { const c = pick(Object.keys(CAPITALS)); return make(pick([`What is the capital of ${c}?`, `capital city of ${c}`, `Which city is the capital of ${c}?`]), (r) => has(r, CAPITALS[c])); }
    case 2: { const w = pick(Object.keys(OPPOSITES)); return make(pick([`What is the opposite of "${w}"?`, `opposite of ${w}?`, `Give me the opposite of the word ${w}.`]), (r) => has(r, OPPOSITES[w])); }
    default: {
      const animal = pick(ANIMALS), a = pick(THINGS), b = pick(THINGS.filter((t) => t !== a)), list = random() < 0.5 ? [a, animal, b] : [a, b, animal];
      // The animal has to be named first. It never is in the question, so echoing that back does not count.
      return make(pick([`Which of these is an animal: ${list.join(", ")}?`, `${list[0]}, ${list[1]} or ${list[2]}: which one is alive?`]), (r) => { const at = where(r, animal + "s?"); return at < where(r, a) && at < where(r, b); });
    }
  }
}
