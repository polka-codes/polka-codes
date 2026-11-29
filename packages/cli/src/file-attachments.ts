import type { JsonUserModelMessage, JsonFilePart as ModelFilePart, JsonImagePart as ModelImagePart } from '@polka-codes/core'

export type JsonImagePart = {
  type: 'image'
  mediaType: string
  image: string // base64 encoded
}

export type JsonFilePart = {
  type: 'file'
  mediaType: string
  filename: string
  data: string // base64 encoded
}

export function createUserMessageWithFiles(text: string, files: readonly (JsonFilePart | JsonImagePart)[] = []): JsonUserModelMessage {
  const attachments = files.map((file): ModelFilePart | ModelImagePart =>
    file.type === 'file'
      ? { type: 'file', mediaType: file.mediaType, filename: file.filename, data: { type: 'base64', value: file.data } }
      : { type: 'image', mediaType: file.mediaType, image: { type: 'base64', value: file.image } },
  )
  return { role: 'user', content: [{ type: 'text', text }, ...attachments] }
}
