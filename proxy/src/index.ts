// startrip 쪼개기 프록시 (Cloudflare Worker)
// 브라우저(index.html)가 { goal, level } 을 POST 하면 Gemini 가 단계 배열을 돌려줘요.
// API 키는 이 Worker 의 secret 에만 있고, 정적 페이지에는 절대 들어가지 않아요.

interface Env {
  GEMINI_API_KEY: string;
  ALLOWED_ORIGINS?: string;
  MODEL?: string;
}

// index.html 의 LEVELS 와 같은 순서 · 같은 단계 수여야 해요.
const LEVELS: [name: string, desc: string, count: number][] = [
  ["큼직하게", "단계 단위 · 예) 작업물 고르기, 페이지 구성하기", 3],
  ["적당히", "할 일 단위 · 예) 목차 정하기, 표지 만들기", 5],
  ["자세하게", "세부 단계 단위 · 예) 작업물 설명 한 줄씩 쓰기", 7],
  ["치밀하게", "동작 단위 · 예) 작업 폴더 열기", 9],
];
const MAX_GOAL_CHARS = 200;

const SYSTEM =
  "너는 할 일을 잘게 쪼개 주는 도우미야. 사용자가 미루지 않고 바로 시작할 수 있게 목표를 실행 단계로 나눠줘.\n" +
  "규칙:\n" +
  "- 요청한 개수만큼, 실제로 하는 순서대로\n" +
  "- 각 단계는 한국어로 20자 이내의 짧은 행동 문장 (예: \"목차 정하기\")\n" +
  "- 번호, 이모지, 설명을 붙이지 말 것\n" +
  "- 첫 단계는 5분 안에 끝낼 수 있을 만큼 작게";

function corsHeaders(origin: string | null, env: Env): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // 허용 목록이 비어 있으면 전부 허용(개발용). file:// 로 연 페이지는 origin 이 "null" 로 와요.
  const ok = allowed.length === 0 || (origin !== null && allowed.includes(origin));
  return {
    "Access-Control-Allow-Origin": ok && origin ? origin : allowed[0] ?? "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function json(body: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(origin, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, cors);

    const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (allowed.length > 0 && (origin === null || !allowed.includes(origin))) {
      return json({ error: "origin_not_allowed" }, 403, cors);
    }

    let body: { goal?: unknown; level?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return json({ error: "bad_json" }, 400, cors);
    }
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    const level = typeof body.level === "number" ? body.level : -1;
    if (!goal || goal.length > MAX_GOAL_CHARS) return json({ error: "bad_goal" }, 400, cors);
    if (!Number.isInteger(level) || level < 0 || level >= LEVELS.length) {
      return json({ error: "bad_level" }, 400, cors);
    }
    const [name, desc, n] = LEVELS[level];

    const model = env.MODEL || "gemini-3.5-flash-lite";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const payload = {
      systemInstruction: { parts: [{ text: SYSTEM }] },
      contents: [
        {
          role: "user",
          parts: [{ text: `목표: "${goal}"\n쪼개기 크기: ${name} (${desc})\n정확히 ${n}개 단계로 나눠줘.` }],
        },
      ],
      generationConfig: {
        maxOutputTokens: 1024,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: { steps: { type: "ARRAY", items: { type: "STRING" } } },
          required: ["steps"],
        },
      },
    };

    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify(payload),
      });
    } catch {
      return json({ error: "upstream", status: 0 }, 502, cors);
    }
    if (!res.ok) {
      // Gemini 오류의 종류(status·reason)만 돌려줘요. 키 값은 절대 담기지 않아요.
      let reason = "";
      let gStatus = "";
      try {
        const e = (await res.json()) as {
          error?: { status?: string; details?: { reason?: string }[] };
        };
        gStatus = e.error?.status ?? "";
        reason = e.error?.details?.find((d) => d.reason)?.reason ?? "";
      } catch {}
      if (res.status === 429) return json({ error: "rate_limited", reason: gStatus }, 429, cors);
      if (res.status === 401 || res.status === 403 || reason === "API_KEY_INVALID") {
        return json({ error: "server_auth", status: res.status, reason: reason || gStatus }, 500, cors);
      }
      return json({ error: "upstream", status: res.status, reason: reason || gStatus }, 502, cors);
    }

    try {
      const data = (await res.json()) as {
        candidates?: { content?: { parts?: { text?: string }[] } }[];
      };
      const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
      const parsed = JSON.parse(text) as { steps?: unknown };
      const steps = (Array.isArray(parsed.steps) ? parsed.steps : [])
        .map((x) => String(x).trim())
        .filter(Boolean)
        .slice(0, n);
      if (steps.length < 2) return json({ error: "no_output" }, 502, cors);
      return json({ steps }, 200, cors);
    } catch {
      return json({ error: "no_output" }, 502, cors);
    }
  },
} satisfies ExportedHandler<Env>;
