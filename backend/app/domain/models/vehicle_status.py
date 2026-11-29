from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class VehicleStatus:
    connected: bool
    armed: bool
    flight_mode: str | None
    last_heartbeat_utc: datetime | None


@dataclass(frozen=True)
class HomePosition:
    latitude_deg: float
    longitude_deg: float
    altitude_msl_m: float
    received_s: float
