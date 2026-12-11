import jaPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ja.json' with { type: 'json' }
import koPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ko.json' with { type: 'json' }
import frPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/fr.json' with { type: 'json' }
import dePhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/de.json' with { type: 'json' }
import esPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/es.json' with { type: 'json' }
import itPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/it.json' with { type: 'json' }
import ruPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/ru.json' with { type: 'json' }
import ptBRPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/pt-BR.json' with { type: 'json' }
import hansPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/zh-Hans.json' with { type: 'json' }
import hantPhrases from '../../../ios/Kit/Sources/CodyncKit/Resources/Languages/zh-Hant.json' with { type: 'json' }
import { installCatalog, type CatalogLanguage } from './l10n-core.ts'

export * from './l10n-core.ts'

const catalogs = {
  zh: hansPhrases, 'zh-Hant': hantPhrases, ja: jaPhrases, ko: koPhrases, fr: frPhrases, de: dePhrases,
  es: esPhrases, 'pt-BR': ptBRPhrases, ru: ruPhrases, it: itPhrases,
}

for (const [language, catalog] of Object.entries(catalogs)) installCatalog(language as CatalogLanguage, catalog)
