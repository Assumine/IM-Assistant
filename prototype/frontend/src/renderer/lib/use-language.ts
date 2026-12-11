import { useEffect, useSyncExternalStore } from 'react'
import { prefs } from './prefs'
import { intlLocale, resetLine, systemLanguage, translate, type AppLanguage } from '../../shared/l10n-core'
import { catalogRevision, prepareLanguage, subscribeCatalogs } from './language-catalogs'

export function useAppLanguage(): AppLanguage {
  const language = useSyncExternalStore(prefs.appLanguage.subscribe, prefs.appLanguage.get)
  useSyncExternalStore(subscribeCatalogs, catalogRevision)
  useEffect(() => {
    void prepareLanguage(language).catch((error) => console.warn('Could not load the language catalog', error))
  }, [language])
  return language
}

/** Translates one chrome string for the language chosen in Settings. */
export function useTr(): (text: string) => string {
  const language = useAppLanguage()
  const system = systemLanguage()
  return (text) => translate(text, language, system)
}

/** "resets 3h 20m" for the language chosen in Settings. */
export function useResetLine(): (raw: string) => string {
  const language = useAppLanguage()
  const system = systemLanguage()
  return (raw) => resetLine(raw, language, system)
}

/** The `Intl` locale tag for the language chosen in Settings (dates, durations). */
export function useIntlLocale(): string {
  return intlLocale(useAppLanguage(), systemLanguage())
}
