import { Show } from 'solid-js'

export interface SearchBarProps {
  value: string
  onInput: (s: string) => void
  matchCount: number
}

export function SearchBar(props: SearchBarProps) {
  return (
    <div class="search-bar">
      <input
        type="text"
        placeholder="search facets... (title, status:done, label:bug)"
        value={props.value}
        onInput={(e) => props.onInput(e.currentTarget.value)}
      />
      <Show when={props.value}>
        <span class="match-count">
          {props.matchCount} match{props.matchCount === 1 ? '' : 'es'}
        </span>
      </Show>
    </div>
  )
}
