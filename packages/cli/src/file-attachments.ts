import { isUtf8 } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { JsonUserModelMessage, JsonFilePart as ModelFilePart, JsonImagePart as ModelImagePart } from '@polka-codes/core'
import { lookup } from 'mime-types'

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

export async function readFileAttachments(files: string[] = [], directory = process.cwd()): Promise<(JsonFilePart | JsonImagePart)[]> {
  return Promise.all(
    files.map(async (filename) => {
      const bytes = await readFile(resolve(directory, filename))
      const mediaType = lookup(filename) || 'application/octet-stream'
      const data = bytes.toString('base64')
      if (mediaType.startsWith('image/')) return { type: 'image', mediaType, image: data }
      // Common source files such as TypeScript and JSON are not classified as text by MIME lookup.
      const text = mediaType !== 'application/pdf' && isUtf8(bytes) && !bytes.includes(0)
      return { type: 'file', mediaType: text && !mediaType.startsWith('text/') ? 'text/plain' : mediaType, filename, data }
    }),
  )
}

export function createUserMessageWithFiles(text: string, files: readonly (JsonFilePart | JsonImagePart)[] = []): JsonUserModelMessage {
  const attachments = files.map((file): ModelFilePart | ModelImagePart =>
    file.type === 'file'
      ? { type: 'file', mediaType: file.mediaType, filename: file.filename, data: { type: 'base64', value: file.data } }
      : { type: 'image', mediaType: file.mediaType, image: { type: 'base64', value: file.image } },
  )
  return { role: 'user', content: [{ type: 'text', text }, ...attachments] }
}
