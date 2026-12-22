/**
 * Shares out a model's layers, using as few computers as it can. Layers stay in order: the Host's first, then each helper's.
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
  // Every extra computer slows each word down, so one that can hold everything does. The Host if it can, or else the fastest.
  // Otherwise the fastest is filled up first, and the next only takes what is left. Without everyone's speed, the biggest goes first.
  const timed = rooms.every((_, i) => speeds[i] > 0), rank = timed ? speeds : most, order = most.map((_, i) => i).sort((a, b) => rank[b] - rank[a]);
  const alone = most[0] >= total ? 0 : order.find((i) => most[i] >= total), share = most.map(() => 0); let left = total;
  for (const i of alone === undefined ? order : [alone]) { share[i] = Math.min(most[i], left); left -= share[i]; }
  let at = 0; return share.map((n) => ({ from: at, to: (at += n) }));
}
