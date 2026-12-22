/**
 * Shares out a model's layers in order: the Host first, then each helper.
 * Bigger offers get more layers. offers[0] is the Host. All sizes in bytes.
 * @returns {{from:number,to:number}[] | {missing:number}} missing = how many more bytes the room needs
 */
export function planSplit(layers, offers, { hostExtra = 0, working = 0 } = {}) {
  const biggest = Math.max(...layers), total = layers.length;
  const room = offers.map((o, i) => Math.max(0, Math.floor((o - working - (i ? 0 : hostExtra)) / biggest)));
  const fits = room.reduce((a, b) => a + b, 0);
  // The Host keeps the word list and word picker whatever happens.
  if (offers[0] < working + hostExtra) return { missing: working + hostExtra - offers[0], host: true };
  if (fits < total) return { missing: (total - fits) * biggest };
  const share = room.map((r) => Math.floor((total * r) / fits));
  for (let left = total - share.reduce((a, b) => a + b, 0), i = 0; left > 0; i = (i + 1) % share.length) if (share[i] < room[i]) { share[i]++; left--; }
  let at = 0; return share.map((n) => ({ from: at, to: (at += n) }));
}
