import { expect, spyOn, test } from 'bun:test'
import { isVersionPublished } from './publish'

test('only a definite registry miss makes a release version eligible for publishing', async () => {
  const request = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockRejectedValueOnce(new Error('connection reset'))

  try {
    await expect(isVersionPublished('@polka-codes/core', '1.2.3')).resolves.toBe(false)
    await expect(isVersionPublished('@polka-codes/core', '1.2.3')).resolves.toBe(true)
    await expect(isVersionPublished('@polka-codes/core', '1.2.3')).rejects.toThrow('HTTP 429')
    await expect(isVersionPublished('@polka-codes/core', '1.2.3')).rejects.toThrow('Could not check @polka-codes/core@1.2.3')
    expect(request).toHaveBeenCalledWith(
      'https://registry.npmjs.org/@polka-codes/core/-/core-1.2.3.tgz',
      expect.objectContaining({ method: 'HEAD' }),
    )
  } finally {
    request.mockRestore()
  }
})
