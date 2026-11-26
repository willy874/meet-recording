import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from '@mui/material/styles'
import CssBaseline from '@mui/material/CssBaseline'
import InitColorSchemeScript from '@mui/material/InitColorSchemeScript'
import '@fontsource/roboto-flex/400.css'
import './index.css'
import { theme } from './theme'
import App from './App.tsx'

// React's development build records a `performance.measure()` entry for
// nearly every component re-render (for DevTools' "Components ⚛" track), and
// Chrome keeps every one of them until cleared. During a long live job that
// grew the tab by gigabytes. Production builds don't record them at all; this
// only keeps `npm run dev` / `meet-cli --dev` sessions usable. Clearing loses
// nothing unless a Performance recording is running — and that recording
// keeps its own copy of the timeline.
if (import.meta.env.DEV) {
  setInterval(() => performance.clearMeasures(), 10_000)
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <InitColorSchemeScript attribute="data-mui-color-scheme" defaultMode="system" />
    <ThemeProvider theme={theme} defaultMode="system">
      <CssBaseline enableColorScheme />
      <App />
    </ThemeProvider>
  </StrictMode>,
)
