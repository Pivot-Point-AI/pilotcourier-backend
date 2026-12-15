import mongoose, { Schema } from 'mongoose';
const Counter = mongoose.model('BookingCounter', new Schema({ _id: String, value: Number }));
export async function nextBookingReference(): Promise<string> {
  // Atomic allocation across all API workers. Failed bookings may leave gaps.
  const row = await Counter.findOneAndUpdate({ _id: 'booking' }, [{ $set: {
    value: { $add: [{ $ifNull: ['$value', 1000] }, 1] },
  } }], { upsert: true, new: true });
  if (!row || !Number.isSafeInteger(row.value)) throw new Error('Booking counter unavailable');
  return `PC-${row.value}`;
}
