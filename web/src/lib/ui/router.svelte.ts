/** Minimal hash router: #/path. The token sync link uses a separate #t=… fragment. */

function current(): string {
  const h = location.hash.replace(/^#/, '')
  return h.startsWith('/') ? h : '/'
}

class Router {
  path = $state(current())

  constructor() {
    window.addEventListener('hashchange', () => (this.path = current()))
  }

  get parts(): string[] {
    return this.path.split('/').filter(Boolean)
  }
}

export const router = new Router()

export function go(path: string): void {
  location.hash = path
}
