"""
Official YAMNet class mapping and AudioSet taxonomy resolution.

Source: Google Research AudioSet YAMNet class map (yamnet_class_map.csv).
License: Apache 2.0.

Resolves class indices, AudioSet Machine Identifiers (MIDs), and display names.
Code must always resolve classes dynamically by MID or display name.
"""

import csv
import os
from dataclasses import dataclass
from typing import Dict, List, Optional, Set

# Canonical path to the cached YAMNet class map CSV
DEFAULT_CLASS_MAP_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
    ".side-cache",
    "models",
    "yamnet",
    "yamnet_class_map.csv",
)


@dataclass(frozen=True)
class YAMNetClass:
    """Single AudioSet class mapped in YAMNet."""

    index: int
    mid: str
    display_name: str


class YAMNetClassMap:
    """Bidirectional index and lookup table for YAMNet AudioSet classes."""

    def __init__(self, csv_path: Optional[str] = None):
        self.csv_path = csv_path or DEFAULT_CLASS_MAP_PATH
        self.classes: List[YAMNetClass] = []
        self._by_index: Dict[int, YAMNetClass] = {}
        self._by_mid: Dict[str, YAMNetClass] = {}
        self._by_name: Dict[str, YAMNetClass] = {}

        if os.path.isfile(self.csv_path):
            self._load_csv(self.csv_path)

    def _load_csv(self, path: str) -> None:
        with open(path, "r", encoding="utf-8") as fh:
            reader = csv.reader(fh)
            header = next(reader, None)  # index, mid, display_name
            for row in reader:
                if len(row) < 3:
                    continue
                idx = int(row[0].strip())
                mid = row[1].strip()
                name = row[2].strip()
                item = YAMNetClass(index=idx, mid=mid, display_name=name)
                self.classes.append(item)
                self._by_index[idx] = item
                self._by_mid[mid] = item
                self._by_name[name.lower()] = item

    def __len__(self) -> int:
        return len(self.classes)

    def get_by_index(self, index: int) -> Optional[YAMNetClass]:
        return self._by_index.get(index)

    def get_by_mid(self, mid: str) -> Optional[YAMNetClass]:
        return self._by_mid.get(mid)

    def get_by_name(self, name: str) -> Optional[YAMNetClass]:
        return self._by_name.get(name.strip().lower())

    # Curated GTA RP MID sets
    COMBAT_MIDS: Set[str] = {
        "/m/032s66",  # Gunshot, gunfire
        "/m/04zjc",   # Machine gun
        "/m/073cg4",  # Cap gun
        "/m/014zdl",  # Explosion
    }

    EMERGENCY_MIDS: Set[str] = {
        "/m/03kmc9",  # Siren
        "/m/04qvtq",  # Police car (siren)
        "/m/012n7d",  # Ambulance (siren)
        "/m/012ndj",  # Fire engine, fire truck (siren)
        "/m/03j1ly",  # Emergency vehicle
    }

    VEHICLE_MIDS: Set[str] = {
        "/m/07rknqz",  # Skidding
        "/m/0h9mv",    # Tire squeal
        "/m/07yv9",    # Vehicle
        "/m/012f08",   # Motor vehicle (road)
        "/m/0k4j",     # Car
        "/m/02mk9",    # Engine
    }

    SOCIAL_MIDS: Set[str] = {
        "/m/01j3sz",   # Laughter
        "/m/07r660_",  # Giggle
        "/m/03qc9zr",  # Screaming
        "/m/07sr1lc",  # Yell
        "/m/053hz1",   # Cheering
        "/m/028ght",   # Applause
    }

    MUSIC_MIDS: Set[str] = {
        "/m/04rlf",    # Music
        "/m/025td0t",  # Background music
        "/m/01z7dr",   # Video game music
    }

    def get_combat_indices(self) -> Set[int]:
        return {self._by_mid[m].index for m in self.COMBAT_MIDS if m in self._by_mid}

    def get_emergency_indices(self) -> Set[int]:
        return {self._by_mid[m].index for m in self.EMERGENCY_MIDS if m in self._by_mid}

    def get_vehicle_indices(self) -> Set[int]:
        return {self._by_mid[m].index for m in self.VEHICLE_MIDS if m in self._by_mid}

    def get_social_indices(self) -> Set[int]:
        return {self._by_mid[m].index for m in self.SOCIAL_MIDS if m in self._by_mid}

    def get_music_indices(self) -> Set[int]:
        return {self._by_mid[m].index for m in self.MUSIC_MIDS if m in self._by_mid}
