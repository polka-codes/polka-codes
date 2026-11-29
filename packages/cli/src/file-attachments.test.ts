import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileAttachments } from './file-attachments'

test('attaches source and extensionless files as readable text and preserves binary media', async () => {
  const project = await mkdtemp(join(tmpdir(), 'polka-file-attachments-'))
  try {
    const source = 'export const name = "Café";'
    const binary = Buffer.from([0x47, 0, 0xff])
    await Promise.all([
      writeFile(join(project, 'example.ts'), source),
      writeFile(join(project, 'Dockerfile'), 'FROM scratch'),
      writeFile(join(project, 'video.ts'), binary),
      writeFile(join(project, 'manual.pdf'), '%PDF-1.4'),
    ])

    const files = await readFileAttachments(['example.ts', 'Dockerfile', 'video.ts', 'manual.pdf'], project)
    expect(files.map((file) => file.mediaType)).toEqual(['text/plain', 'text/plain', 'video/mp2t', 'application/pdf'])
    expect(files[0]).toMatchObject({ type: 'file', filename: 'example.ts', data: Buffer.from(source).toString('base64') })
    expect(files[2]).toMatchObject({ type: 'file', data: binary.toString('base64') })
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})
