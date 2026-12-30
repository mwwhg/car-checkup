# Notes for this car

This car is invented. It shows what a notes file can hold: write your own as `cars/<your-car>/notes.md`.
Say "not sure" about anything you have not confirmed, instead of guessing, and give the source.

## Codes seen on this car
| Code | Module | Meaning | What to do |
|---|---|---|---|
| P0171 | 7E0 engine | Mixture too lean. The long-term fuel correction is about +18 %, which agrees with it | Look for an intake air leak first |
| P0420 | 7E0 engine | Catalytic converter efficiency below threshold | Fix P0171 first, clear, drive, read again |
| C0035-13 | 740 ABS | Left front wheel speed sensor, open circuit. Not failing when read | Check the plug and cable |
| U0121-00 | 7A0 cluster | Lost contact with the ABS computer for a moment. Not failing when read | See if it returns after C0035 is fixed |

Source: SAE J2012 standard definitions.

## Symptoms without a code
- Whistle from the engine at idle. Probably the same air leak as P0171. Not confirmed.

## Looks alarming, is not
- The Body computer often cuts its reply short. That means "not read", not "faulty".
