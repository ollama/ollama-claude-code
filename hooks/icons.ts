export function chevronSvg(direction: 'up' | 'down'): string {
  const path = direction === 'down' ? 'M3 4.5 6 7.5 9 4.5' : 'M3 7.5 6 4.5 9 7.5'
  return `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 12 12">
    <style>@media (prefers-color-scheme: dark) { path { stroke: #b5b5b5 } }
      @media (forced-colors: active) { path { stroke: ButtonText } }</style>
    <path d="${path}" fill="none" stroke="#646464" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`
}
