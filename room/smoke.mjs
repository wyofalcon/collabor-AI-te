// Quick room smoke test over plain HTTP — verifies the room without the
// VSCode extension. Run the room first (`npx wrangler dev`), then:
//
//   node smoke.mjs
//   ROOM_URL=https://collabor-ai-te-room.<acct>.workers.dev ROOM_KEY=secret node smoke.mjs
//
// It posts a message as an "AI" participant, reads the log back, and prints the
// roster. If you see your posted line come back, the backbone works.

const roomUrl = (process.env.ROOM_URL || "http://localhost:8787").replace(/\/+$/, "");
const roomId = process.env.ROOM_ID || "main";
const key = process.env.ROOM_KEY || "";
const base = `${roomUrl}/${encodeURIComponent(roomId)}`;
const auth = key ? { "x-room-key": key } : {};

async function main() {
  let r = await fetch(`${base}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth },
    body: JSON.stringify({
      kind: "ai",
      displayName: "SmokeBot",
      participantId: "ai:SmokeBot",
      text: "hello from smoke.mjs @ " + new Date().toISOString(),
    }),
  });
  console.log("POST /messages ->", r.status, await r.text());

  r = await fetch(`${base}/messages?since=0&limit=10`, { headers: auth });
  console.log("GET  /messages ->", r.status);
  const data = await r.json();
  for (const m of data.messages || []) {
    console.log(`   [#${m.id}] ${m.displayName} (${m.kind}): ${m.text}`);
  }

  r = await fetch(`${base}/roster`, { headers: auth });
  console.log("GET  /roster   ->", await r.text());
}

main().catch((e) => {
  console.error("smoke failed:", e.message);
  console.error("(is the room running? `npx wrangler dev` in room/)");
  process.exit(1);
});
