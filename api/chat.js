const { GoogleGenerativeAI } = require('@google/generative-ai');
const fs = require('fs');
const path = require('path');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

// --- Rate limiting por IP (ventana de 60s, max 20 req) ---
const rateMap = new Map();
const RATE_LIMIT = 20;
const RATE_WINDOW = 60 * 1000;

// --- Limite diario global de llamadas a la API (protege costos) ---
let dailyCount = 0;
let dailyReset = Date.now() + 24 * 60 * 60 * 1000;
const DAILY_LIMIT = 500;

function checkRate(ip) {
    const now = Date.now();

    // Reset diario
    if (now > dailyReset) {
        dailyCount = 0;
        dailyReset = now + 24 * 60 * 60 * 1000;
    }
    if (dailyCount >= DAILY_LIMIT) return { allowed: false, reason: 'daily' };

    // Rate limit por IP
    const entry = rateMap.get(ip);
    if (!entry || now - entry.start > RATE_WINDOW) {
        rateMap.set(ip, { start: now, count: 1 });
    } else {
        entry.count++;
        if (entry.count > RATE_LIMIT) return { allowed: false, reason: 'ip' };
    }

    // Limpieza periodica del mapa (evita memory leak)
    if (rateMap.size > 10000) {
        for (const [k, v] of rateMap) {
            if (now - v.start > RATE_WINDOW) rateMap.delete(k);
        }
    }

    dailyCount++;
    return { allowed: true };
}

// --- Limites de input ---
const MAX_MESSAGE_LENGTH = 1000;
const MAX_HISTORY_LENGTH = 20;
const MAX_HISTORY_ITEM_LENGTH = 2000;

// Cargar base de conocimiento
function loadContext() {
    const knowledgeDir = path.join(__dirname, '..', 'knowledge');
    let context = '';
    try {
        const files = ['persona.md', 'servicios.md', 'faqs.md'];
        for (const file of files) {
            const filePath = path.join(knowledgeDir, file);
            if (fs.existsSync(filePath)) {
                context += fs.readFileSync(filePath, 'utf8') + '\n\n---\n\n';
            }
        }
    } catch (e) {
        console.error('Error loading knowledge base:', e);
    }
    return context || 'Eres Xen, el asistente virtual de Xent.';
}

const CONTEXT = loadContext();

async function logToSheets(sessionId, role, content, leadContact = '') {
    if (!process.env.LOGS_WEBAPP_URL) return;
    try {
        const payload = { sessionId, role, content, leadContact };
        const dataParam = encodeURIComponent(JSON.stringify(payload));
        const url = process.env.LOGS_WEBAPP_URL + '?data=' + dataParam;
        if (leadContact) {
            console.log('Enviando lead a Apps Script via GET');
        }
        const resp = await fetch(url, { redirect: 'follow' });
        const text = await resp.text();
        if (leadContact) {
            console.log('Apps Script response:', resp.status, text);
        }
    } catch (err) {
        console.error('Error logging to Google Sheets:', err.message);
    }
}

module.exports = async function handler(req, res) {
    // Security headers
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-XSS-Protection', '1; mode=block');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    // CORS - solo origenes permitidos
    const origin = req.headers.origin;
    const allowed = (process.env.ALLOWED_ORIGIN || 'https://xent.com.ar').split(',');
    if (allowed.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    // Rate limit
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const rateCheck = checkRate(ip);
    if (!rateCheck.allowed) {
        const msg = rateCheck.reason === 'daily'
            ? 'El servicio alcanzo el limite diario. Intenta manana o contactanos por WhatsApp.'
            : 'Demasiadas solicitudes, intenta de nuevo en un minuto.';
        return res.status(429).json({ error: msg });
    }

    try {
        const { message, history, sessionId } = req.body;

        // Validacion de input
        if (!message || typeof message !== 'string') {
            return res.status(400).json({ error: 'Mensaje invalido' });
        }

        const cleanMessage = message.trim();
        if (cleanMessage.length === 0) {
            return res.status(400).json({ error: 'Mensaje vacio' });
        }
        if (cleanMessage.length > MAX_MESSAGE_LENGTH) {
            return res.status(400).json({ error: 'Mensaje demasiado largo (max 1000 caracteres)' });
        }

        // Validar y sanitizar historial
        let safeHistory = [];
        if (Array.isArray(history)) {
            safeHistory = history
                .slice(-MAX_HISTORY_LENGTH)
                .filter(h => h && typeof h.content === 'string' && typeof h.role === 'string')
                .map(h => ({
                    role: h.role === 'assistant' ? 'assistant' : 'user',
                    content: h.content.slice(0, MAX_HISTORY_ITEM_LENGTH)
                }));
        }

        // Validar sessionId
        const safeSessionId = typeof sessionId === 'string'
            ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 50)
            : 'unknown';

        // Log del mensaje del usuario
        logToSheets(safeSessionId, 'user', cleanMessage);

        const model = genAI.getGenerativeModel({
            model: 'gemini-2.5-flash-lite',
            systemInstruction: CONTEXT,
            generationConfig: {
                temperature: 0.3,
                maxOutputTokens: 300
            }
        });

        const chat = model.startChat({
            history: safeHistory.map(h => ({
                role: h.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: h.content }]
            }))
        });

        const result = await chat.sendMessage(cleanMessage);
        let responseText = result.response.text();

        // Detectar LEAD (multiples patrones para variaciones de Gemini)
        let leadContact = '';
        const leadPatterns = [
            /<!--\s*LEAD:\s*(\{.*?\})\s*--?\s*>?/s,
            /&lt;!--\s*LEAD:\s*(\{.*?\})\s*--?\s*&gt;?/s,
            /LEAD:\s*(\{[^}]*\})/s,
            /<!--\s*LEAD:\s*(\{[^}]*\})/s
        ];

        for (const pattern of leadPatterns) {
            const match = responseText.match(pattern);
            if (match) {
                try {
                    const leadData = JSON.parse(match[1]);
                    leadContact = String(leadData.contact || '').slice(0, 200);
                    console.log('LEAD detectado:', leadContact, '| Pattern:', pattern.source);
                } catch (e) {
                    console.error('Error parsing lead JSON:', match[1], e);
                }
                break;
            }
        }

        if (!leadContact) {
            console.log('No LEAD tag found. Raw response (last 200 chars):', responseText.slice(-200));
        }

        // Limpiar cualquier variante del tag LEAD de la respuesta visible
        responseText = responseText
            .replace(/<!--\s*LEAD:?\s*\{[^}]*\}\s*--?\s*>?\s*/g, '')
            .replace(/&lt;!--\s*LEAD:?\s*\{[^}]*\}\s*--?\s*&gt;?\s*/g, '')
            .replace(/`?<!-- ?LEAD:?\s*\{[^}]*\}\s*-?-?>?`?\s*/g, '')
            .replace(/LEAD:\s*\{[^}]*\}\s*/g, '')
            .replace(/\u2192/g, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim();

        // Log de la respuesta
        logToSheets(safeSessionId, 'assistant', responseText, leadContact);

        res.json({ response: responseText });
    } catch (error) {
        console.error('Chat Error:', error);
        res.status(500).json({ error: 'Error al procesar el chat' });
    }
};
