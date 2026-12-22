/**
 * Shares out a model's layers in order: the Host first, then each helper. Memory sets the most each computer can hold.
 * Speed decides how much of that it gets, so they all take about equally long. Without everyone's speed, memory decides.
 * rooms[0] is the Host. Sizes in bytes, speeds in GB of weights a second.
 * @returns {{from:number,to:number}[] | {missing:number}} missing = how many more bytes the group needs
 */
export function planSplit(layers, rooms, { hostExtra = 0, working = 0, speeds = [] } = {}) {
  const biggest = Math.max(...layers), total = layers.length;
  const most = rooms.map((o, i) => Math.max(0, Math.floor((o - working - (i ? 0 : hostExtra)) / biggest)));
  const fits = most.reduce((a, b) => a + b, 0);
  // The Host keeps the word list and word picker whatever happens.
  if (rooms[0] < working + hostExtra) return { missing: working + hostExtra - rooms[0], host: true };
  if (fits < total) return { missing: (total - fits) * biggest };
  const timed = rooms.every((_, i) => speeds[i] > 0), weight = timed ? speeds : most, share = most.map(() => 0);
  const after = (i) => (share[i] + 1 + (timed && !i ? hostExtra / biggest : 0)) / weight[i]; // the Host also picks the words
  // Each layer goes to whoever would be done with it first.
  for (let left = total; left; left--) { let to = -1; for (let i = 0; i < most.length; i++) if (share[i] < most[i] && (to < 0 || after(i) < after(to))) to = i; share[to]++; }
  let at = 0; return share.map((n) => ({ from: at, to: (at += n) }));
}
