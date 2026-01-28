export default defineEventHandler(async (event) => {
  // Verificar autenticación (opcional pero recomendado)
  // const user = await getUserFromEvent(event); // Si tienes auth middleware

  const config = useRuntimeConfig();
  const apiKey = config.openaiApiKey;

  if (!apiKey) {
    throw createError({
      statusCode: 500,
      statusMessage: 'OpenAI API Key not configured',
    });
  }

  const body = await readMultipartFormData(event);
  if (!body || body.length === 0) {
    throw createError({
      statusCode: 400,
      statusMessage: 'No audio file provided',
    });
  }

  const audioFile = body.find((item) => item.name === 'file');
  if (!audioFile) {
    throw createError({
      statusCode: 400,
      statusMessage: 'File field missing',
    });
  }

  // Crear un Blob/File para enviar a OpenAI
  const formData = new FormData();
  const blob = new Blob([audioFile.data], { type: audioFile.type || 'audio/webm' });
  formData.append('file', blob, audioFile.filename || 'recording.webm');
  formData.append('model', 'whisper-1');
  // Prompt to help with context. We use the translations endpoint to ensure the output is ALWAYS in English.
  formData.append('prompt', 'English, conversation, technical support, TarsAI, agriculture, sensors');

  try {
    // Changed from 'transcriptions' to 'translations' to force English output
    const response = await fetch('https://api.openai.com/v1/audio/translations', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
      body: formData,
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.error?.message || 'OpenAI API Error');
    }

    const data = await response.json();
    return { text: data.text };
  } catch (error: any) {
    console.error('Transcription error:', error);
    throw createError({
      statusCode: 500,
      statusMessage: error.message || 'Error transcribing audio',
    });
  }
});
