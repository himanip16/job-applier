import { redirect } from 'next/navigation';

// Home is not a destination: Discover is. A server redirect, so there is no
// flash of a page that only exists to send you somewhere else.
export default function Home() {
  redirect('/discover');
}
