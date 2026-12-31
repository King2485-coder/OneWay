# iPhone linked-device UI patch

`iphone-ui-181.patch` contains the reviewed Settings changes for the retained OneWay 2.0.4 (180) iOS source, prepared for the next TestFlight candidate. Apply and review it against that retained iOS source.

The patch restores Settings → Linked Devices, reports temporary phone-link unavailability, clears that feedback on sign-in changes, and explains that future phone setup needs an authorized phone.

Local validation completed: 23 synthetic Swift setup tests, plus 72 related server tests in each of the default and production-route test profiles. The corresponding server change advertises the existing link/management contract only after global release admission.

ONP and Standard admission gates, account keys, device approval and posting approval controls remain unchanged. Live reviewer enrollment and handoff remain untested while held. Paid generation, transfers, music purchases and payouts remain disabled.
