'use client';

import { useT } from '@/i18n/provider';
import type { MessageKey } from '@/i18n/types';
import type { CrmActivity } from './api';
import s from './crm.module.css';

const KIND_KEYS: Readonly<Record<string, MessageKey>> = {
  message: 'crm.kind.message',
  call: 'crm.kind.call',
  note: 'crm.kind.note',
  deal_event: 'crm.kind.deal_event',
  appointment: 'crm.kind.appointment',
};

/**
 * The append-only activity timeline, shared by the contact and
 * company detail screens. The company's list is the API's rollup
 * (rows tagged with the company plus its contacts' rows, already
 * de-duplicated server-side); this component only renders what it is
 * given. Bodies render in full — the 500-char minimization binds the
 * agent tools, not the human surface.
 */
export function ActivityTimeline({
  activities,
  locale,
}: {
  activities: readonly CrmActivity[];
  locale: string;
}) {
  const t = useT();
  if (activities.length === 0) {
    return <p>{t('crm.activities.empty')}</p>;
  }
  const when = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <ul className={s.timeline}>
      {activities.map((activity) => (
        <li key={activity.id}>
          <span className={s.kind}>
            {KIND_KEYS[activity.kind] ? t(KIND_KEYS[activity.kind]) : activity.kind}
          </span>{' '}
          <span className={s.meta}>{when.format(new Date(activity.created_at))}</span>
          {activity.body ? <p className={s.notes}>{activity.body}</p> : null}
        </li>
      ))}
    </ul>
  );
}
