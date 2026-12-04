import type { Metadata } from 'next';
import { LoginForm } from '@/components/LoginForm';

export const metadata: Metadata = { title: 'Kamvale Partner login · Kamvale' };

export default function WorkerLoginPage() {
  return <LoginForm role="worker" />;
}
