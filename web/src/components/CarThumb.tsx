import { useCarLook } from '../lib/look';
import type { Vehicle } from '../lib/types';
import CarArt from './CarArt';

/** The car as it looks today, small: for the vehicle chips on Garage and the sidebar switcher. */
export default function CarThumb({ v }: { v: Vehicle }) {
  const car = useCarLook(v);
  return <CarArt {...car} thumb mode={v.sold || v.historyOnly ? 'muted' : 'parked'} />;
}
