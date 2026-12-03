/** The conditions line a Cronococa results sheet prints under its classification. */
const number = (value) => (value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

export const parseConditions = (text) => {
  const match = text.match(/Track Temp:\s*([\d.]+)\s*°?\s*C\s+Air Temp:\s*([\d.]+)\s*°?\s*C\s+Humidity:\s*([\d.]+)\s*%\s+Track Status:\s*([A-Z]+)/s);
  return {
    trackTempC: number(match?.[1]),
    airTempC: number(match?.[2]),
    humidityPct: number(match?.[3]),
    trackStatus: match ? match[4].toLowerCase() : null
  };
};

/** The sheets say DRY or WET; any other word is not a call. */
export const wetDryFromTrackStatus = (status) => (['dry', 'wet'].includes(status) ? status : null);
