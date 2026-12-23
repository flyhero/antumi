import { runPlugin } from '@antumi/plugin-sdk'
import manifest from '../manifest.json' with { type: 'json' }
import { pages } from './pages.js'

// The manifest's events are for the page alone (host.on), so there is no `events` here and Antumi
// never starts this process for one.
runPlugin({ manifest, pages })
