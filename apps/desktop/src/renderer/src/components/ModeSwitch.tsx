import { ShieldUser, Users } from 'lucide-react'
import { useUI } from '../lib/store'
import { Segmented } from './ui'

/** Who is looking at the screen: the GM with everything, or the players with nothing but maps. Always in the title bar. */
export function ModeSwitch() {
  const mode = useUI((s) => s.mode)
  return (
    <Segmented
      label="Mode"
      value={mode}
      onChange={(next) => useUI.getState().setMode(next)}
      options={[
        { value: 'gm', label: 'GM', icon: ShieldUser, showLabel: true },
        { value: 'player', label: 'Players', icon: Users, showLabel: true },
      ]}
    />
  )
}
