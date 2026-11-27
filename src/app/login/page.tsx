import { redirect } from 'next/navigation';
import { isRole, loginPath } from '@/lib/roles';

/**
 * Each role has its own login route. This keeps the bare /login path — and the
 * older /login?as=<role> links — working by sending them to the right one.
 */
export default async function LoginIndex({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const as = (await searchParams).as;
  redirect(loginPath(isRole(as) ? as : 'customer'));
}
