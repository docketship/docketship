// docketship#5082: the share of pixels that differ between two screenshots of the same size. Chromium decodes both images on a canvas, so the repo needs no image library.
import type { Browser } from 'playwright-core'

export interface PixelDiff {
  width: number
  height: number
  /** Differing pixels over all pixels, 0 to 1. */
  ratio: number
  /** The first image with each differing pixel painted magenta, as a PNG. */
  marked: Buffer
}

/** A channel may differ by this much (of 255) before the pixel counts, which absorbs a color rounded one step apart. */
const TOLERANCE = 2

export async function pixelDiff(browser: Browser, a: Buffer, b: Buffer): Promise<PixelDiff> {
  const page = await browser.newPage()
  try {
    // A string, so the test's compiler adds no helper the page does not have.
    const script = `(async ([x, y, tolerance]) => {
      const load = (src) => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = src })
      const [one, two] = [await load(x), await load(y)]
      if (one.width !== two.width || one.height !== two.height) throw new Error('the images differ in size: ' + one.width + 'x' + one.height + ' and ' + two.width + 'x' + two.height)
      const canvas = document.createElement('canvas'); canvas.width = one.width; canvas.height = one.height
      const draw = canvas.getContext('2d', { willReadFrequently: true })
      const read = (img) => { draw.clearRect(0, 0, canvas.width, canvas.height); draw.drawImage(img, 0, 0); return draw.getImageData(0, 0, canvas.width, canvas.height) }
      const second = read(two).data
      const first = read(one)
      let differing = 0
      for (let i = 0; i < first.data.length; i += 4) {
        if (Math.abs(first.data[i] - second[i]) > tolerance || Math.abs(first.data[i + 1] - second[i + 1]) > tolerance || Math.abs(first.data[i + 2] - second[i + 2]) > tolerance) {
          differing++; first.data[i] = 255; first.data[i + 1] = 0; first.data[i + 2] = 255
        }
      }
      draw.putImageData(first, 0, 0)
      return { width: canvas.width, height: canvas.height, ratio: differing / (canvas.width * canvas.height), marked: canvas.toDataURL('image/png') }
    })`
    const url = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`
    const result = (await page.evaluate(`${script}(${JSON.stringify([url(a), url(b), TOLERANCE])})`)) as Omit<PixelDiff, 'marked'> & { marked: string }
    return { ...result, marked: Buffer.from(result.marked.slice(result.marked.indexOf(',') + 1), 'base64') }
  } finally {
    await page.close()
  }
}
