// Safari 14 compatibility must execute before any application module evaluates.
import './compat'

// The website demo: the real renderer on a fake host. The bridge must load first.
import './bridge'
import '../main'

