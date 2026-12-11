import { hasCatalog, installCatalog, resolvedLanguage, systemLanguage, type AppLanguage, type CatalogLanguage } from '../../shared/l10n-core.ts'

const loaders = {
  zh: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/zh-Hans.json'),
  'zh-Hant': () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/zh-Hant.json'),
  ja: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ja.json'),
  ko: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ko.json'),
  fr: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/fr.json'),
  de: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/de.json'),
  es: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/es.json'),
  'pt-BR': () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/pt-BR.json'),
  ru: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ru.json'),
  it: () => import('../../../../ios/Kit/Sources/CodyncKit/Resources/Languages/it.json'),
} satisfies Record<CatalogLanguage, () => Promise<{ default: Record<string, string> }>>

const pending = new Map<CatalogLanguage, Promise<void>>()
const subscribers = new Set<() => void>()
let revision = 0

export const catalogRevision = () => revision
export function subscribeCatalogs(listener: () => void) {
  subscribers.add(listener)
  return () => { subscribers.delete(listener) }
}

function loadCatalog(language: CatalogLanguage) {
  if (hasCatalog(language)) return Promise.resolve()
  let loading = pending.get(language)
  if (!loading) {
    loading = loaders[language]()
      .then(({ default: catalog }) => {
        installCatalog(language, catalog)
        revision++
        for (const notify of subscribers) notify()
      })
      .finally(() => { pending.delete(language) })
    pending.set(language, loading)
  }
  return loading
}

export async function prepareLanguage(preference: AppLanguage, system = systemLanguage()) {
  const language = resolvedLanguage(preference, system)
  if (language === 'en') return
  if (language === 'zh-Hant') await Promise.all([loadCatalog('zh-Hant'), loadCatalog('zh')])
  else await loadCatalog(language)
}
