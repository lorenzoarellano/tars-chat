import { defineEventHandler, readBody, createError } from 'h3';

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig();
  const apiKey = config.openaiApiKey;

  if (!apiKey) {
    throw createError({
      statusCode: 500,
      statusMessage: 'OpenAI API Key not configured',
    });
  }

  const body = await readBody(event);
  const { text, voice } = body;

  if (!text) {
    throw createError({
      statusCode: 400,
      statusMessage: 'Text is required',
    });
  }

  try {
    const response = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: "tts-1",
        input: text,
        voice: voice || "alloy",
      }),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error?.message || 'OpenAI API Error');
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Set appropriate headers for audio
    event.node.res.setHeader('Content-Type', 'audio/mpeg');
    event.node.res.setHeader('Content-Length', buffer.length);

    return buffer;
  } catch (error: any) {
    console.error('TTS Error:', error);
    throw createError({
      statusCode: 500,
      statusMessage: error.message || 'Error generating speech',
    });
  }
});
