/** The only events a demo visitor can send. Nobody can type their own text. */
export const SAMPLE_EVENTS: Record<string, Record<string, unknown>> = {
  'booking.confirmed': {
    bookingId: 'booking_1042',
    room: 'Pier Studio',
    startsAt: '2027-01-14T09:00:00Z',
    guests: 4,
  },
  'booking.moved': {
    bookingId: 'booking_1042',
    from: '2027-01-14T09:00:00Z',
    to: '2027-01-15T13:30:00Z',
  },
  'booking.cancelled': { bookingId: 'booking_0987', reason: 'Guest is ill' },
  'payment.received': { bookingId: 'booking_1042', amount: 18000, currency: 'EUR' },
  'payment.refunded': { bookingId: 'booking_0987', amount: 6500, currency: 'EUR' },
  'room.closed': { room: 'Garden Room', until: '2027-01-20', reason: 'Repairs' },
  'room.opened': { room: 'Garden Room' },
  'review.posted': { bookingId: 'booking_0951', stars: 5 },
};
