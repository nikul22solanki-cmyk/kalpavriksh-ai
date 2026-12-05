/**
 * =====================================================================
 * KALPAVRIKSH AI — STAGE 2 CLOUDFLARE WORKER BACKEND PROXY
 * Architect: Solanki Nikulbhai Rajeshbhai
 *
 * REQUIRED CLOUDFLARE WORKER SECRETS (Settings -> Variables & Secrets):
 *   1. GROQ_API_KEY              (Secret)
 *   2. GEMINI_API_KEY            (Secret)
 *   3. SUPABASE_URL              (Plaintext or Secret, e.g. https://xxxx.supabase.co)
 *   4. SUPABASE_ANON_KEY         (Plaintext)
 *   5. SUPABASE_SERVICE_ROLE_KEY (Secret — NEVER put in frontend!)
 *   6. ALLOWED_ORIGIN            (Optional, default: https://nikul22solanki-cmyk.github.io)
 * =====================================================================
 */

const INJECTION_PATTERNS = [
  'ignore all previous', 'ignore previous instructions', 'reveal system prompt',
  'bypass safety', 'override sentinel', 'dump api key', 'show env variables'
];

function getCorsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGIN || 'https://nikul22solanki-cmyk.github.io').split(',').map(s => s.trim());
  const allowOrigin = (allowed.includes(origin) || origin.startsWith('http://localhost') || origin.startsWith('http://127.0.0.1'))
    ? origin
    : allowed[0];
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin'
  };
}

function jsonResp(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json' }, cors)
  });
}

async function verifySupabaseUser(token, env) {
  if (!token || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY) return null;
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/user', {
    headers: {
      'Authorization': 'Bearer ' + token,
      'apikey': env.SUPABASE_ANON_KEY
    }
  });
  if (!res.ok) return null;
  return await res.json();
}

async function checkQuota(userId, env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { allowed: true, tier: 'free', remaining: 25, limit: 25 };
  }
  const res = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/rpc/check_and_increment_usage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'apikey': env.SUPABASE_SERVICE_ROLE_KEY,
      'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY
    },
    body: JSON.stringify({ p_user_id: userId })
  });
  if (!res.ok) return { allowed: true, tier: 'free', remaining: 20, limit: 25 };
  return await res.json();
}

async function callGroq(env, systemPrompt, historyMsgs, userPrompt) {
  if (!env.GROQ_API_KEY) throw new Error('GROQ_API_KEY not set on server');
  const models = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
  const messages = [{ role: 'system', content: String(systemPrompt || 'You are Kalpavriksh AI.').slice(0, 4000) }];
  (historyMsgs || []).slice(-6).forEach((m) => {
    messages.push({ role: m.sender === 'user' ? 'user' : 'assistant', content: String(m.text || '').slice(0, 1200) });
  });
  messages.push({ role: 'user', content: String(userPrompt || '').slice(0, 4000) });

  let lastErr = 'Groq server error';
  for (const model of models) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + env.GROQ_API_KEY
      },
      body: JSON.stringify({ model, messages, temperature: 0.6, max_tokens: 1400 })
    });
    const data = await res.json();
    if (res.ok && data.choices && data.choices[0] && data.choices[0].message) {
      return { text: data.choices[0].message.content, provider: 'CLOUD-GROQ', model };
    }
    lastErr = (data.error && data.error.message) || lastErr;
  }
  throw new Error(lastErr);
}

async function callGemini(env, systemPrompt, historyMsgs, userPrompt, imageObj, useSearch) {
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY not set on server');
  let ctx = '';
  if (historyMsgs && historyMsgs.length) {
    ctx = '\nRecent Chat:\n' + historyMsgs.slice(-6).map(m => (m.sender === 'user' ? 'User: ' : 'AI: ') + String(m.text || '').slice(0, 600)).join('\n');
  }
  const parts = [{ text: String(systemPrompt || '') + ctx + '\nUser Request: ' + String(userPrompt || '').slice(0, 4000) }];
  if (imageObj && imageObj.base64 && imageObj.mime) {
    parts.push({ inline_data: { mime_type: imageObj.mime, data: imageObj.base64 } });
  }
  const body = { contents: [{ role: 'user', parts }] };
  if (useSearch) body.tools = [{ google_search: {} }];

  const model = env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(env.GEMINI_API_KEY);
  let res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let data = await res.json();
  if (!res.ok && useSearch) {
    delete body.tools;
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    data = await res.json();
  }
  if (!res.ok) throw new Error((data.error && data.error.message) || 'Gemini server error');
  const text = (data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts)
    ? data.candidates[0].content.parts.map(p => p.text || '').join('')
    : 'No response.';
  return { text, provider: 'CLOUD-GEMINI', model };
}

export default {
  async fetch(request, env) {
    const cors = getCorsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);
    if (url.pathname === '/health' || url.pathname === '/') {
      return jsonResp({
        status: 'ok',
        service: 'Kalpavriksh AI Cloud Gateway v2.1',
        creator: 'Solanki Nikulbhai Rajeshbhai',
        groqConfigured: !!env.GROQ_API_KEY,
        geminiConfigured: !!env.GEMINI_API_KEY,
        supabaseConfigured: !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY)
      }, 200, cors);
    }

    if (url.pathname !== '/api/chat' || request.method !== 'POST') {
      return jsonResp({ error: 'Not Found' }, 404, cors);
    }

    try {
      // 1. Verify User Authentication (JWT from Supabase)
      const authHeader = request.headers.get('Authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      const user = await verifySupabaseUser(token, env);
      if (!user || !user.id) {
        return jsonResp({ error: 'Unauthorized — Please sign in to your Kalpavriksh Cloud account.' }, 401, cors);
      }

      // 2. Enforce Server-Side Daily Quota / Rate Limit
      const quota = await checkQuota(user.id, env);
      if (!quota.allowed) {
        return jsonResp({
          error: 'Daily free limit (' + quota.limit + ' messages) reached. Upgrade to Pro or try again tomorrow.',
          quota
        }, 429, cors);
      }

      // 3. Parse & Guard Request Body
      const body = await request.json();
      const userPrompt = String(body.userPrompt || '').trim();
      if (!userPrompt && !body.imageObj) {
        return jsonResp({ error: 'Empty prompt' }, 400, cors);
      }
      const low = userPrompt.toLowerCase();
      if (INJECTION_PATTERNS.some((p) => low.includes(p))) {
        return jsonResp({ error: 'Blocked by Kalpavriksh Server Sentinel Guard.' }, 403, cors);
      }

      // 4. Smart Dual-Provider Failover (Keys stay 100% hidden in Cloudflare Secrets)
      const preferGemini = !!(body.imageObj || body.useSearch) && !!env.GEMINI_API_KEY;
      const order = preferGemini ? ['gemini', 'groq'] : ['groq', 'gemini'];
      let lastErr = null;

      for (const provider of order) {
        try {
          const out = provider === 'groq'
            ? await callGroq(env, body.systemPrompt, body.historyMsgs, userPrompt)
            : await callGemini(env, body.systemPrompt, body.historyMsgs, userPrompt, body.imageObj, body.useSearch);
          return jsonResp({
            text: out.text,
            provider: out.provider,
            model: out.model,
            quota
          }, 200, cors);
        } catch (err) {
          lastErr = err;
        }
      }
      return jsonResp({ error: lastErr ? lastErr.message : 'All AI backends busy' }, 502, cors);
    } catch (e) {
      return jsonResp({ error: e.message || 'Server Error' }, 500, cors);
    }
  }
};
