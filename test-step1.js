import { parseDshEvents } from "./parser.js";

// 直接用你刚才实测抓到的真实样本（包含杂音日志和 thinking）
const fakeDshOutput = `
{"type":"session","sessionId":"session-dc862216-8e3d-4c57-adbb-62755bd4be26","cwd":"C:\\\\Users\\\\Admin"}
{"type":"status","phase":"turn_start","turn":1}
{"type":"status","phase":"step_start","turn":1,"step":1}
[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)
{"type":"thinking","text":"这里是一大堆不想给反重力看的思考废话"}
{"type":"text","text":"收到"}
{"type":"status","phase":"step_end","turn":1,"step":1,"usage":{"inputTokens":233,"outputTokens":2,"cacheReadTokens":14208,"cacheWriteTokens":0,"totalTokens":14443}}
{"type":"final","sessionId":"session-dc862216-8e3d-4c57-adbb-62755bd4be26","reason":{"kind":"completed"},"text":"收到"}
`;

console.log(parseDshEvents(fakeDshOutput));