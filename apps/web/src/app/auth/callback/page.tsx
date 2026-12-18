import {redirect} from 'next/navigation';
import {origins} from '@/lib/sso/core';
export default function Callback(){redirect(`${origins().site}/login.html?dashboard=1`);}
