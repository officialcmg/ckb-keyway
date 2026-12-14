// Temporary, for one run: chain reads for the token force-close run of 2026-12-14. `left <tx>`: epochs left of a commitment's delay.
// `spent <tx>`: whether its cell 0 has been spent. `report`: where the test tokens and the closes stand.
import * as ccc from "@ckb-ccc/core";
const chain = new ccc.ClientPublicTestnet();
const E = e => { const x = ccc.epochFrom(e); const a = Array.isArray(x) ? x : [x.integer ?? x.number, x.numerator ?? x.index, x.denominator ?? x.length]; return Number(a[0]) + Number(a[1]) / Number(a[2]); };
const [command, hash] = process.argv.slice(2);
if (command === "left") {
  const found = await chain.getTransaction(hash);
  const header = await chain.getHeaderByHash(found.blockHash);
  const since = ccc.numFromBytes(ccc.bytesFrom(found.transaction.outputs[0].lock.args).slice(20, 28));
  const number = since & 0xffffffn, index = (since >> 24n) & 0xffffn, length = (since >> 40n) & 0xffffn;
  const delay = Number(number) + (length ? Number(index) / Number(length) : 0);
  console.log((E(header.epoch) + delay - E((await chain.getTipHeader()).epoch)).toFixed(5));
} else if (command === "spent") {
  console.log(await chain.getCellLiveNoCache({ txHash: hash, index: 0 }, false, false) ? "live" : "spent");
} else if (command === "report") {
  const holder = (await ccc.Address.fromString("ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqdufheksjf4ddg2k5f8tgp5q05my8ekrpqrnfprj", chain)).script;
  const xudt = await chain.getKnownScript(ccc.KnownScript.XUdt);
  const KWT = ccc.Script.from({ codeHash: xudt.codeHash, hashType: xudt.hashType, args: holder.hash() });
  const account = (await ccc.Address.fromString("ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqgu4kyuz22kxufnj53tjmeruppsae977ws6pa4wz", chain)).script;
  const peer = ccc.Script.from({ codeHash: "0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8", hashType: "type", args: "0x9a8741caa768c91a2406cb2d1257fd2ed0d88e1b" });
  const tokens = async lock => { let total = 0n; const cells = []; for await (const c of chain.findCellsOnChain({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { script: KWT }, withData: true })) { const a = ccc.numFromBytes(ccc.bytesFrom(c.outputData).slice(0, 16)); total += a; cells.push(`${Number(a) / 1e8} KWT in ${Number(c.cellOutput.capacity) / 1e8} CKB`); } return { total: Number(total) / 1e8, cells }; };
  console.log("account", JSON.stringify(await tokens(account)));
  console.log("peer", JSON.stringify(await tokens(peer)));
  console.log("holder", (await tokens(holder)).total);
  // Each commitment: follow output 0 through its settlements.
  for (const [name, start] of [["channel 2 (closed by the user)", "0xb1bf8b716ce72fa73aea1f167e55cb830e2aafa32a036072e22a20994d96b572"], ["channel 3 (closed by the peer)", "0x9be990fdeaeb2ef8a5862724b37b1c5e50367a0aa4bda2ef23e05fd073299dd4"]]) {
    let txHash = start;
    console.log(name);
    for (let step = 0; step < 6; step++) {
      const found = await chain.getTransaction(txHash);
      const tx = found.transaction;
      const outputs = tx.outputs.map((o, i) => `${i}: ${o.lock.codeHash.startsWith("0x740dee83") ? "commitment lock" : o.lock.eq(account) ? "account" : o.lock.eq(peer) ? "peer key" : `key ${o.lock.args.slice(0, 10)}`} ${Number(o.capacity) / 1e8} CKB${o.type ? ` + ${Number(ccc.numFromBytes(ccc.bytesFrom(tx.outputsData[i]).slice(0, 16))) / 1e8} KWT` : ""}`);
      const header = found.blockHash ? await chain.getHeaderByHash(found.blockHash) : undefined;
      console.log(`  ${txHash.slice(0, 18)} ${found.status} ${header ? new Date(Number(header.timestamp)).toISOString() : ""} inputs ${tx.inputs.length} -> ${outputs.join(" | ")}`);
      if (!tx.outputs[0].lock.codeHash.startsWith("0x740dee83")) break;
      if (await chain.getCellLiveNoCache({ txHash, index: 0 }, false, false)) { console.log("  (output 0 is live: not settled further)"); break; }
      let next;
      for await (const item of chain.findTransactions({ script: tx.outputs[0].lock, scriptType: "lock", scriptSearchMode: "exact" }, "desc", 50)) { if (item.isInput && item.txHash !== txHash) { const candidate = await chain.getTransaction(item.txHash); if (candidate.transaction.inputs.some(input => input.previousOutput.txHash === txHash && Number(input.previousOutput.index) === 0)) { next = item.txHash; break; } } }
      if (!next) { console.log("  (spent, spender not indexed yet)"); break; }
      txHash = next;
    }
  }
}
process.exit(0);
