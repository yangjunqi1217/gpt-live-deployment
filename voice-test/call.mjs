#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const inputArg = process.argv[2];
const textMode = inputArg === '--text';
const text = textMode ? process.argv.slice(3).join(' ').trim() : '';
if (textMode && !text) {
  throw new Error('用法：node call.mjs --text "请用语音回答的问题"');
}

const base = new URL(process.env.LIVE_BASE_URL || 'http://127.0.0.1:18081/v1');
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
if (base.pathname.replace(/\/$/, '') !== '/v1' || base.search || base.hash || base.username || base.password ||
    (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))) {
  throw new Error('LIVE_BASE_URL 应为 https://主机/v1 或本机隧道的 http://127.0.0.1:端口/v1。');
}
const keyFile = process.env.LIVE_KEY_FILE || new URL('./client-key', import.meta.url);
const replyFile = process.env.LIVE_REPLY_FILE || new URL(textMode ? './text-reply.wav' : './reply.wav', import.meta.url);
const key = (process.env.LIVE_CLIENT_KEY ?? await readFile(keyFile, 'utf8')).trim();
if (!key || /\s/.test(key)) {
  throw new Error('请提供网关签发的 Client Key。');
}
const authHeaders = { authorization: `Bearer ${key}`, 'openai-alpha': 'quicksilver=v2' };
const headers = { ...authHeaders, 'content-type': 'application/json' };

function request(path, options = {}, timeout = 10000) {
  return fetch(new URL(path, base), { ...options, redirect: 'error', signal: AbortSignal.timeout(timeout) });
}

if (inputArg === '--check') {
  const unauthenticated = await request('/v1/models');
  await unauthenticated.body?.cancel();
  if (unauthenticated.status !== 401) {
    throw new Error(`GET /v1/models 未带 Key，预期 HTTP 401，实际 HTTP ${unauthenticated.status}。`);
  }
  const authenticated = await request('/v1/models', { headers: authHeaders });
  if (authenticated.status !== 200) {
    await authenticated.body?.cancel();
    throw new Error(`GET /v1/models 带 Key，预期 HTTP 200，实际 HTTP ${authenticated.status}。`);
  }
  const models = await authenticated.json();
  if (!Array.isArray(models.data)) throw new Error('模型列表返回格式异常。');
  console.log(`GET /v1/models 验证通过（无 Key 401，有 Key 200，可见模型 ${models.data.length} 个）。`);
  process.exit(0);
}

const { default: wrtc } = await import('@roamhq/wrtc');
const prompt = textMode ? null : await readFile(inputArg || new URL('./prompt.pcm', import.meta.url));
if (prompt && (!prompt.length || prompt.length % 2 !== 0)) {
  throw new Error('音频须为非空的单声道 48 kHz PCM s16le 文件。');
}
const { RTCAudioSource, RTCAudioSink } = wrtc.nonstandard;
const audioSource = new RTCAudioSource();
const outgoingTrack = audioSource.createTrack();
const peer = new wrtc.RTCPeerConnection();
const channel = peer.createDataChannel('oai-events');
const sinks = [];
const audioChunks = [];
const eventTypes = new Set();
const rateLimits = {};
const rate = 48000;
const samplesPerFrame = rate / 100;
let capture = false;
let voicedFrames = 0;
let lastVoiceAt = 0;
let inputText = '';
let outputText = '';
let outputDone = '';
let remoteSampleRate = 0;
let remoteChannelCount = 0;
let callPath;
let signallingStatus;
let hangupStatus;
let textEventError;
let silenceTimer;

function handleEvent(data) {
  let event;
  try { event = JSON.parse(data); } catch { return; }
  if (typeof event.type !== 'string') return;
  eventTypes.add(event.type);
  switch (event.type) {
    case 'error':
      if (textMode) {
        textEventError = (event.error?.message || 'GPT Live 拒绝了文本事件。').replaceAll(key, '[REDACTED]');
      }
      break;
    case 'input_transcript.added':
      inputText += event.item?.text || '';
      break;
    case 'output_transcript.added':
      outputText += event.item?.text || '';
      break;
    case 'conversation.input_transcript.turn_marked':
    case 'conversation.item.input_audio_transcription.completed':
      inputText = event.transcript || inputText;
      break;
    case 'conversation.output_transcript.delta':
    case 'response.output_audio_transcript.delta':
      outputText += event.delta || '';
      break;
    case 'response.output_audio_transcript.done':
      outputDone = event.transcript || outputDone;
      break;
  }
}

channel.addEventListener('message', (event) => handleEvent(event.data));
peer.addEventListener('track', ({ track }) => {
  if (track.kind !== 'audio') return;
  const sink = new RTCAudioSink(track);
  sinks.push(sink);
  sink.addEventListener('data', ({ samples, sampleRate, channelCount }) => {
    if (!capture) return;
    remoteSampleRate = sampleRate;
    remoteChannelCount = channelCount;
    const frame = Buffer.alloc(samples.length * 2);
    let energy = 0;
    for (let i = 0; i < samples.length; i += 1) {
      frame.writeInt16LE(samples[i], i * 2);
      energy += samples[i] * samples[i];
    }
    if (Math.sqrt(energy / samples.length) >= 100) {
      voicedFrames += 1;
      lastVoiceAt = Date.now();
    }
    audioChunks.push(frame);
  });
});
peer.addTrack(outgoingTrack);

function wave(data, sampleRate, channels) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(data.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function until(check, ms) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await delay(100);
  return Boolean(check());
}

try {
  await peer.setLocalDescription(await peer.createOffer());
  await until(() => peer.iceGatheringState === 'complete', 2500);
  const response = await request('/v1/live', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sdp: peer.localDescription.sdp,
      session: {
        instructions: '请用中文简短回答用户的问题。',
        delegation: { type: 'client' },
      },
    }),
  }, 40000);
  signallingStatus = response.status;
  for (const [name, value] of response.headers) {
    if (/^x-(codex-)?(primary|secondary)-(used-percent|over-limit)$/.test(name)) rateLimits[name] = value;
  }
  const answer = await response.text();
  if (!response.ok) {
    const error = (() => { try { return JSON.parse(answer).error; } catch { return undefined; } })();
    const code = typeof error?.code === 'string' && /^[a-z0-9_-]{1,80}$/i.test(error.code)
      ? ` (${error.code.replaceAll(key, '[REDACTED]')})` : '';
    throw new Error(`POST /v1/live 返回 HTTP ${response.status}${code}。`);
  }
  const location = response.headers.get('location');
  if (!location || !/^\/v1\/realtime\/calls\/[a-z0-9_-]{1,128}$/i.test(location)) {
    throw new Error('网关未返回有效的通话 Location。');
  }
  callPath = location;
  await peer.setRemoteDescription({ type: 'answer', sdp: answer });
  if (!await until(() => peer.connectionState === 'connected', 15000)) {
    throw Error(`WebRTC did not connect (${peer.connectionState}, ICE ${peer.iceConnectionState}).`);
  }

  capture = true;
  if (textMode) {
    if (!await until(() => channel.readyState === 'open', 5000)) {
      throw new Error('WebRTC 数据通道没有打开。');
    }
    const silence = new Int16Array(samplesPerFrame);
    silenceTimer = setInterval(() => {
      audioSource.onData({ samples: silence, sampleRate: rate, channelCount: 1,
                           bitsPerSample: 16, numberOfFrames: samplesPerFrame });
    }, 10);
    channel.send(JSON.stringify({
      type: 'session.context.append',
      channel: 'speakable',
      content: [{ type: 'input_text', text }],
    }));
  } else {
    const totalFrames = Math.ceil(prompt.length / (samplesPerFrame * 2)) + 100;
    const started = performance.now();
    for (let i = 0; i < totalFrames; i += 1) {
      const frame = new Int16Array(samplesPerFrame);
      for (let j = 0; j < frame.length; j += 1) {
        const offset = (i * samplesPerFrame + j) * 2;
        if (offset + 1 >= prompt.length) break;
        frame[j] = prompt.readInt16LE(offset);
      }
      audioSource.onData({ samples: frame, sampleRate: rate, channelCount: 1, bitsPerSample: 16,
                           numberOfFrames: samplesPerFrame });
      await delay(Math.max(1, started + (i + 1) * 10 - performance.now()));
    }
  }

  const receivedVoice = () => voicedFrames >= 20 && Date.now() - lastVoiceAt >= 1600;
  await until(() => textEventError || receivedVoice(), 20000);
  if (textEventError) throw new Error(textEventError);
  if (!receivedVoice()) {
    throw new Error('Connected, but did not receive enough non-silent audio for a spoken answer.');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  clearInterval(silenceTimer);
  capture = false;
  if (callPath) {
    try {
      const hangup = await request(callPath + '/hangup', { method: 'POST', headers }, 5000);
      hangupStatus = hangup.status;
      await hangup.arrayBuffer();
    } catch { hangupStatus = 'failed'; }
  }
  for (const sink of sinks) sink.stop();
  outgoingTrack.stop();
  peer.close();
}

if (voicedFrames >= 20) {
  await writeFile(replyFile,
                  wave(Buffer.concat(audioChunks), remoteSampleRate, remoteChannelCount), { mode: 0o600 });
}
console.log(JSON.stringify({
  signallingStatus,
  hangupStatus,
  voicedFrames,
  inputText,
  outputText: outputDone || outputText,
  eventTypes: [...eventTypes],
  rateLimits,
}, null, 2));
await delay(250);
process.exit(process.exitCode || 0);
