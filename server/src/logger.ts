import pino from 'pino'

// Never log credentials, message bodies or OTPs. Anything that could carry them is redacted.
export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  redact: {
    paths: [
      'password', '*.password', 'apiKey', '*.apiKey', 'creds', '*.creds', 'keys', '*.keys',
      'text', '*.text', 'message', '*.message.conversation', 'qr', '*.qr', 'cookie', '*.cookie',
      'req.headers.cookie', 'req.headers.authorization',
    ],
    censor: '[redacted]',
  },
})
