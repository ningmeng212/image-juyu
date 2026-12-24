/** Copy the bundled community inspiration images next to the server bundle. */
import { mkdir, readdir, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(root, 'src', 'inspiration', 'data', 'images')
const target = join(root, 'lib', 'inspiration', 'images')

await mkdir(target, { recursive: true })
const files = (await readdir(source)).filter(name => /\.(?:png|jpe?g|webp)$/i.test(name))
await Promise.all(files.map(name => copyFile(join(source, name), join(target, name))))
console.log(`copied ${files.length} inspiration images to lib/inspiration/images`)
